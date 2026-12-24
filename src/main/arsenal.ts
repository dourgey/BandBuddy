import { linkedAmpLoad, requiresBrowserOutputHandoff } from '@shared/arsenal.js'
import { recoverFloatCapture } from './wave-recovery.js'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, rm, stat, copyFile } from 'node:fs/promises'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { dialog, shell } from 'electron'
import { z } from 'zod'
import { createEffectModule, moduleChain, storeEffectChain, effectChainSchema, effectStructureKey, trackEffectsSchema, type ArsenalCommand, type ArsenalWorkspace, type ArsenalTake, type ArsenalMonitorState, type ArsenalPreset, type ArsenalState, type EffectChainSnapshot, type MonitorMode, type PreparedEffects, type ToneAsset, type TrackEffects } from '@shared/arsenal.js'
import { factoryPresets } from '@shared/effect-catalog.js'
import { recordingMonitorGain } from '@shared/practice-mix.js'
import type { RealtimeConfig } from '@shared/realtime-separation.js'
import type { PracticeState } from '@shared/domain.js'
import type { BandBuddyDatabase } from './database.js'
import type { AppPaths } from './paths.js'
import type { MediaService } from './media.js'
import type { AudioHostClient } from './audio-host.js'
import type { RecordingService } from './recording.js'
import { runProcess } from './process.js'
import { runSignalsmithPitchShift } from './pitch-shift.js'
import { decodeNam, namNormalizationGain } from './nam.js'
import { chainModules, chainNodes } from '@shared/arsenal.js'
import { ArsenalOutputTransport } from './arsenal-output.js'
import { loadBundledIrs, personalizeBundledIr } from './bundled-irs.js'

const hash = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')
async function hashFile(file:string):Promise<string>{const h=createHash('sha256');for await(const chunk of createReadStream(file))h.update(chunk as Buffer);return h.digest('hex')}
export function decodeIr(bytes: Buffer): { channels: number[][]; sampleRate: number; bitDepth: number; encoding: 'pcm' | 'float' } {
  if (bytes.length < 44 || bytes.toString('ascii',0,4)!=='RIFF' || bytes.toString('ascii',8,12)!=='WAVE') throw new Error('请选择有效的 WAV 箱体 IR')
  const riffEnd=bytes.readUInt32LE(4)+8
  if(riffEnd>bytes.length||riffEnd<44)throw new Error('IR 文件不完整')
  let format=0, channels=0, rate=0, bits=0, blockAlign=0, byteRate=0, data: Buffer | null=null
  for(let p=12;p+8<=riffEnd;) {
    const key=bytes.toString('ascii',p,p+4),size=bytes.readUInt32LE(p+4),start=p+8
    if(start+size>riffEnd) throw new Error('IR 文件不完整')
    if(key==='fmt ' && size>=16) {format=bytes.readUInt16LE(start);channels=bytes.readUInt16LE(start+2);rate=bytes.readUInt32LE(start+4);bits=bytes.readUInt16LE(start+14);blockAlign=bytes.readUInt16LE(start+12);byteRate=bytes.readUInt32LE(start+8);if(format===65534){if(size<40||bytes.readUInt16LE(start+16)<22||!bytes.subarray(start+26,start+40).equals(Buffer.from('000000001000800000aa00389b71','hex')))throw new Error('不支持的 WAV 扩展格式');format=bytes.readUInt16LE(start+24)}}
    if(key==='data') data=bytes.subarray(start,start+size)
    const end=start+size
    // Some original Cubase/BWF exports omit the padding before their iXML chunk.
    // Preserve the WAV bytes; only accept this recognizable legacy boundary.
    p=end+(size%2 && bytes.toString('ascii',end,end+4)!=='iXML'?1:0)
  }
  if(!data || ![1,2].includes(channels) || rate<8000 || rate>192000 || !((format===1 && [16,24,32].includes(bits)) || (format===3 && bits===32))) throw new Error('IR 需要单声道或立体声 PCM/Float WAV，8–192 kHz')
  if(blockAlign!==bits/8*channels||byteRate!==rate*blockAlign)throw new Error('IR WAV 帧格式无效')
  const frames=data.length/(bits/8*channels)
  if(!Number.isInteger(frames) || frames<1 || frames>rate*2) throw new Error('箱体 IR 长度必须大于 0 且不超过 2 秒')
  const result=Array.from({length:channels},()=>new Array<number>(frames))
  for(let i=0;i<frames;++i) for(let c=0;c<channels;++c) {const p=(i*channels+c)*bits/8;const v=format===3?data.readFloatLE(p):bits===16?data.readInt16LE(p)/32768:bits===24?data.readIntLE(p,3)/8388608:data.readInt32LE(p)/2147483648;if(!Number.isFinite(v)) throw new Error('IR 包含无效采样');result[c]![i]=v}
  if(!result.some(channel=>channel.some(v=>v!==0)))throw new Error('IR 为静音文件')
  return {channels:result,sampleRate:rate,bitDepth:bits,encoding:format===3?'float':'pcm'}
}
type RealtimeRoute = Pick<RealtimeConfig, 'source' | 'output'>
type MonitorRoute = Pick<ArsenalMonitorState, 'backend' | 'outputEndpointId' | 'trackId'>

function checkMonitorRoute(monitor: MonitorRoute, realtime: RealtimeRoute | null): void {
  if (!realtime) return
  if (monitor.trackId) throw new Error('请先关闭录音轨监听，再使用实时分轨和军火库监听')
  const endpoint = monitor.outputEndpointId
  if (!endpoint) return
  if (endpoint === realtime.source) throw new Error('军火库监听输出不能与实时分轨的音频来源相同，请将监听输出设为耳机或音箱。')
  if (monitor.backend === 'wasapi-exclusive' && endpoint === realtime.output) {
    throw new Error('要让军火库和实时分轨共用输出设备，请在军火库选择 WASAPI 共享模式。')
  }
}

export class ArsenalService {
  private openingMonitor: MonitorRoute | null = null
  get ownsMonitorSession(): boolean { return this.state.active || this.openingMonitor !== null }
  get hasQuickCapture(): boolean { return this.currentTake !== null }
  assertRealtimeCompatible(config: RealtimeRoute): void {
    if (this.openingMonitor) checkMonitorRoute(this.openingMonitor, config)
    if (this.state.active) checkMonitorRoute(this.state, config)
  }
  readonly outputTransport = new ArsenalOutputTransport(packet => this.feed(packet))
  private readonly root: string
  private readonly bundledIrs: ReturnType<typeof loadBundledIrs>
  private state: ArsenalMonitorState={active:false,mode:'off',sampleRate:0,bufferFrames:0,latencyMs:0,peak:[],outputPeak:0,xruns:0,error:null}
  private structure=''
  private busy: Promise<unknown> = Promise.resolve()
  private trackStructure = new Map<string,string>()
  private decodedAssets = new Map<string,{model?:string;ir?:number[][]}>()
  private workspace: ArsenalWorkspace = {draft:null,takes:[],quick:{recording:false,looping:false,durationMs:0}}
  private currentTake: ArsenalTake | null = null
  constructor(private paths:AppPaths,private db:BandBuddyDatabase,private media:MediaService,private host:AudioHostClient,private recording:RecordingService,private emit:(s:ArsenalMonitorState)=>void,private changed:()=>void,private occupied:()=>boolean,
    private realtimeRoute: () => RealtimeRoute | null = () => null) {
    this.root=path.join(paths.dataRoot,'arsenal')
    this.bundledIrs=loadBundledIrs(paths.cabinetIrRoot?.())
    try {const saved=JSON.parse(readFileSync(path.join(this.root,'workspace.json'),'utf8'));this.workspace.favorites=saved.favorites??[];this.workspace.draft=saved.draft?{...saved.draft,chain:effectChainSchema.parse(saved.draft.chain)}:null;this.workspace.takes=(saved.takes??[]).map((t:ArsenalTake)=>({...t,chain:effectChainSchema.parse(t.chain)}));if(saved.pending){const t=saved.pending as ArsenalTake;const file=path.join(this.root,`${t.id}.dry.wav`);if(existsSync(file)){this.workspace.takes.unshift(this.recoverTake(t));}}}catch { /* A first launch has no workspace. Existing audio files remain untouched. */ }
    host.onEvent(e=>{if(!this.state.active)return;if(e.event==='meter'){this.state={...this.state,peak:e.data.peak,outputPeak:e.data.diagnostics?.finalPeak??e.data.outputPeak??0,xruns:e.data.xruns,tunerActive:e.data.tunerActive,tunerHz:e.data.tunerHz,dspLoad:e.data.dspLoad,dspLatencyMs:e.data.dspLatencyMs,diagnostics:e.data.diagnostics,clock:e.data.clock,plugin:e.data.plugin,pcmUnderruns:e.data.pcmUnderruns};this.emit(this.state)}else if(e.event==='error'||e.event==='crashed'){this.state={...this.state,active:false,mode:'off',backend:undefined,outputEndpointId:undefined,outputName:undefined,trackId:null,error:e.data.error};this.workspace.quick={recording:false,looping:false,durationMs:0};if(this.currentTake){const pending=this.currentTake;this.currentTake=null;const recovery=this.busy.catch(()=>undefined).then(async()=>{this.workspace.takes.unshift(this.recoverTake(pending));await this.persistWorkspace()});this.busy=recovery;void recovery.catch(()=>undefined)}this.emit(this.state)}})
  }
  list(): ArsenalState {
    const assets = this.db.sqlite.prepare('SELECT json FROM tone_assets ORDER BY created_at DESC').all() as { json: string }[]
    const presets = this.db.sqlite.prepare('SELECT json FROM arsenal_presets ORDER BY updated_at DESC').all() as { json: string }[]
    return {
      assets: this.libraryAssets(assets.map(row => JSON.parse(row.json))),
      presets: [...presets.map(row => {
        const preset = JSON.parse(row.json) as ArsenalPreset
        return { ...preset, chain: effectChainSchema.parse(preset.chain) }
      }), ...factoryPresets()].filter(p=>!p.factory).map(p=>({...p,favorite:this.workspace.favorites?.includes(p.id)??p.favorite}))
    }
  }
  private libraryAssets(saved:ToneAsset[]):ToneAsset[] {
    const byId=new Map(saved.map(a=>[a.id,a]))
    return [...saved.filter(a=>!this.bundledIrs.has(a.id)),...Array.from(this.bundledIrs.values(),({asset})=>personalizeBundledIr(asset,byId.get(asset.id)))]
  }
  private asset(id:string):ToneAsset {
    const row=this.db.sqlite.prepare('SELECT json FROM tone_assets WHERE id=?').get(id) as {json:string}|undefined
    const saved:ToneAsset|undefined=row?JSON.parse(row.json):undefined,bundled=this.bundledIrs.get(id)
    if(bundled)return personalizeBundledIr(bundled.asset,saved)
    if(!saved)throw new Error(`音色资源缺失：${id}`)
    return saved
  }
  private file(a:ToneAsset):string {return this.bundledIrs.get(a.id)?.file??path.join(this.root,`${a.id}.${a.kind==='nam'?'nam':'wav'}`)}
  async importAsset(kind:'nam'|'ir',sampleRate?:number):Promise<ToneAsset|null> {
    const result=await dialog.showOpenDialog({title:kind==='nam'?'导入 NAM 音色':'导入箱体 IR',properties:['openFile','multiSelections'],filters:[{name:kind==='nam'?'NAM':'WAV',extensions:kind==='nam'?['nam','nam2']:['wav']}]})
    if(result.canceled || !result.filePaths[0])return null
    let first:ToneAsset|null=null;const failures:string[]=[];for(const file of result.filePaths){try{const item=await this.importFile(kind,file,sampleRate);first??=item}catch(e){failures.push(`${path.basename(file)}：${e instanceof Error?e.message:String(e)}`)}}if(failures.length)throw new Error(`已导入 ${result.filePaths.length-failures.length} 个，${failures.length} 个未导入\n${failures.join('\n')}`);return first
  }
  private async importFile(kind:'nam'|'ir',file:string,sampleRate?:number):Promise<ToneAsset> {
    if((await stat(file)).size>64*1024*1024)throw new Error('文件超过 64 MB 导入上限')
    const bytes=await readFile(file), id=hash(bytes),old=this.list().assets.find(a=>a.id===id);if(old)return old
    const item:ToneAsset={id,kind,name:path.basename(file,path.extname(file)),sampleRate:0,channels:1,durationMs:0,metadata:{},createdAt:new Date().toISOString()}
    if(kind==='nam') {
      Object.assign(item,decodeNam(bytes,sampleRate))
      const m=createEffectModule('amp');m.settings.amp.engine='nam';const chain=moduleChain(m),manifest=path.join(this.root,`${randomUUID()}.validate.json`);await mkdir(this.root,{recursive:true});try{await writeFile(manifest,JSON.stringify({sampleRate:item.sampleRate,prepared:{chain,model:bytes.toString('utf8'),modelRate:item.sampleRate,ir:null,irRate:48000}}));const check=await runProcess(this.paths.audioHostExecutable(),['--validate-effects',manifest]);if(check.code)throw new Error(`当前引擎无法加载此模型：${check.stderr}`)}finally{await rm(manifest,{force:true})}
    }else {const ir=decodeIr(bytes);item.sampleRate=ir.sampleRate;item.channels=ir.channels.length;item.durationMs=ir.channels[0]!.length/ir.sampleRate*1000;item.metadata={sha256:id,originalFileName:path.basename(file),bitDepth:ir.bitDepth,encoding:ir.encoding,processing:'original',leadingSilenceFrames:ir.channels[0]!.findIndex((_,i)=>ir.channels.some(channel=>channel[i]!==0))}}
    await mkdir(this.root,{recursive:true});const destination=this.file(item);await writeFile(`${destination}.part`,bytes);await rename(`${destination}.part`,destination)
    this.db.sqlite.prepare('INSERT INTO tone_assets(id,json,created_at) VALUES(?,?,?)').run(id,JSON.stringify(item),item.createdAt)
    return item
  }
  savePreset(input:{id?:string;name:string;chain:EffectChainSnapshot;tags?:string[];favorite?:boolean}):ArsenalPreset {
    const chain=effectChainSchema.parse(input.chain);this.validateReferences(chain)
    const old=input.id?this.list().presets.find(p=>p.id===input.id):undefined
    if(input.id&&!old)throw new Error('预设不存在')
    const now=new Date().toISOString(),preset:ArsenalPreset={id:old&&!old.factory?old.id:randomUUID(),name:z.string().trim().min(1).max(100).parse(input.name),chain,revision:old&&!old.factory?old.revision+1:1,createdAt:old?.createdAt??now,updatedAt:now,tags:input.tags??old?.tags??[],favorite:input.favorite??old?.favorite??false}
    this.db.sqlite.prepare('INSERT INTO arsenal_presets(id,json,updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json,updated_at=excluded.updated_at').run(preset.id,JSON.stringify({...preset,chain:storeEffectChain(chain)}),now);return preset
  }
  deletePreset(id:string):void {this.db.sqlite.prepare('DELETE FROM arsenal_presets WHERE id=?').run(id)}
  async deleteAsset(id:string):Promise<void> {
    if(this.bundledIrs.has(id))throw new Error('内置 IR 随软件提供，不能删除')
    const asset=this.asset(id)
    const refs=[...this.list().presets.map(p=>JSON.stringify(p.chain)),...this.db.sqlite.prepare('SELECT effects_json AS json FROM recording_tracks WHERE effects_json IS NOT NULL UNION ALL SELECT effects_snapshot_json AS json FROM recording_takes WHERE effects_snapshot_json IS NOT NULL').all().map((r:any)=>r.json)]
    refs.push(JSON.stringify(this.workspace),JSON.stringify(this.currentTake))
    if(refs.some(r=>r.includes(id))||this.state.active)throw new Error('资源正在被预设、草稿、录音或监听引用，不能删除')
    this.db.sqlite.prepare('DELETE FROM tone_assets WHERE id=?').run(id);await rm(this.file(asset),{force:true})
  }
  private validateReferences(chain:EffectChainSnapshot):void {if(chain.modules){for(const module of chain.modules)this.validateReferences(moduleChain(module));return;}for(const [type,id] of [['nam',chain.amp.assetId],['ir',chain.cab.assetId],['ir',chain.cab.secondaryAssetId]] as const)if(id&&this.asset(id).kind!==type)throw new Error('音色资源类型不匹配');if(chain.amp.enabled&&chain.amp.engine==='nam'&&!chain.amp.assetId)throw new Error('请先选择 NAM 模型');if(chain.cab.enabled&&chain.cab.engine==='ir'&&!chain.cab.assetId)throw new Error('请先选择箱体 IR')}
  private async decoded(asset:ToneAsset):Promise<{model?:string;ir?:number[][]}>{
    const old=this.decodedAssets.get(asset.id);if(old)return old
    const bytes=await readFile(this.file(asset))
    if(this.bundledIrs.has(asset.id)&&hash(bytes)!==asset.id)throw new Error(`内置 IR 文件校验失败：${asset.name}`)
    const value=asset.kind==='nam'?{model:bytes.toString('utf8')}:{ir:decodeIr(bytes).channels}
    const cost=(v:{model?:string;ir?:number[][]}):number=>(v.model?.length??0)*2+(v.ir?.reduce((sum,c)=>sum+c.length*8,0)??0),limit=64*1024*1024
    if(cost(value)>limit)return value
    while(this.decodedAssets.size&&(this.decodedAssets.size>=12||[...this.decodedAssets.values()].reduce((sum,v)=>sum+cost(v),cost(value))>limit))this.decodedAssets.delete(this.decodedAssets.keys().next().value!)
    this.decodedAssets.set(asset.id,value);return value
  }
  async prepare(input:EffectChainSnapshot):Promise<PreparedEffects> {
    const chain=effectChainSchema.parse(input);this.validateReferences(chain)
    if (chain.plugins?.length) {
      const nodes: NonNullable<PreparedEffects['pluginGraph']>['nodes'] = []
      for (const node of chainNodes(chain)) {
        if (node.type === 'plugin') nodes.push({ ...node.plugin, kind: 'plugin', id: node.id })
        else nodes.push({ kind: 'builtin', id: node.id, prepared: { ...await this.prepare(moduleChain(node)), ...(node.type === 'amp' ? { ampLoad: linkedAmpLoad(chain, node.id) } : {}) } })
      }
      const base = await this.prepare({ ...chain, plugins: undefined })
      return { ...base, pluginGraph: { version: 1, inputGainDb: chain.inputGainDb, outputGainDb: chain.outputGainDb, nodes } }
    }
    if (chain.modules) return { chain, modules: await Promise.all(chain.modules.map(async m => ({ ...await this.prepare(moduleChain(m)), ...(m.type === 'amp' ? { ampLoad: linkedAmpLoad(chain, m.id) } : {}) }))), model: null, modelRate: 48000, ir: null, irRate: 48000 }
    const model=chain.order.includes('amp')&&chain.amp.engine==='nam'&&chain.amp.assetId?this.asset(chain.amp.assetId):null,ir=(chain.order.includes('cab')||chain.order.includes('amp'))&&chain.cab.engine==='ir'&&chain.cab.assetId?this.asset(chain.cab.assetId):null
    const secondary=chain.order.includes('cab')&&chain.cab.engine==='ir'&&chain.cab.secondaryAssetId?this.asset(chain.cab.secondaryAssetId):null
    let namInputGain=1,namOutputGain=1
    if(model&&chain.amp.calibration){const input=model.metadata.input_level_dbu;if(chain.amp.inputDbU===null||typeof input!=='number')throw new Error('模型或声卡缺少输入标定值');namInputGain=10**((chain.amp.inputDbU-input)/20)}
    if(model&&chain.amp.outputMode==='calibrated'){const output=model.metadata.output_level_dbu;if(chain.amp.outputDbU===null||typeof output!=='number')throw new Error('模型或声卡缺少输出标定值');namOutputGain=10**((output-chain.amp.outputDbU)/20)}
    if(model&&chain.amp.outputMode==='normalized')namOutputGain=namNormalizationGain(model.metadata.loudness)
    return {chain,model:model?(await this.decoded(model)).model!:null,modelRate:model?.sampleRate??48000,ir:ir?(await this.decoded(ir)).ir!:null,irRate:ir?.sampleRate??48000,secondaryIr:secondary?(await this.decoded(secondary)).ir!:null,secondaryIrRate:secondary?.sampleRate??48000,namInputGain,namOutputGain}
  }
  async setTrack(trackId:string,input:TrackEffects):Promise<void> {
    const effects=trackEffectsSchema.parse(input);this.validateReferences(effects.chain)
    if(!this.db.getRecordingTrack(trackId))throw new Error('录音轨不存在')
    if(this.recording.getState().recordingTrackId===trackId && this.recording.isActive()) {
      const structure=effectStructureKey(effects.chain)
      await this.host.setEffects({mode:effects.monitorMode==='off'?0:effects.monitorMode==='dry'||!effects.enabled?1:2,...(this.trackStructure.get(trackId)===structure?{chain:effects.chain}:{prepared:await this.prepare(effects.chain)})});this.trackStructure.set(trackId,structure)
    }
    if (!this.recording.isActive() && (effects.monitorMode !== 'off' || this.state.trackId === trackId)) {
      await this.monitor(effects.monitorMode, effects.chain, trackId)
    }
    this.db.sqlite.prepare('UPDATE recording_tracks SET effects_json=?,updated_at=? WHERE id=?').run(JSON.stringify({...effects,chain:storeEffectChain(effects.chain)}),new Date().toISOString(),trackId);this.changed()
  }
  private monitorGain(trackId?: string, practice?: PracticeState): number {
    if (!trackId) return 1
    const track = this.db.getRecordingTrack(trackId)
    const song = track ? this.db.getSong(track.songId) : null
    return song ? recordingMonitorGain(song, trackId, practice?.songId === song.id ? practice : song.practice) : 0
  }
  async refreshMonitorMix(practice?: PracticeState): Promise<void> {
    const trackId = this.recording.isActive() ? this.recording.getState().recordingTrackId : this.state.active ? this.state.trackId : null
    if (trackId && this.host.activeSampleRate()) await this.host.setEffects({ monitorGain: this.monitorGain(trackId, practice) })
  }
  private async updateLive(params:Record<string,unknown>):Promise<void>{
    for(let attempt=0;;attempt++){try{await this.host.setEffects(params);return}catch(e){if(attempt>=5||!String(e).includes('EFFECT_CHAIN_LOADING'))throw e;await new Promise(resolve=>setTimeout(resolve,20))}}
  }
  monitorState():ArsenalMonitorState{return this.state}
  async feed(input:{bus:number;sampleRate:number;samples:number[];reset?:boolean}):Promise<boolean>{if(!this.state.active||!this.state.redirectBrowserOutput)return false;return this.host.arsenalPcm(input)}
  private recoverTake(t:ArsenalTake):ArsenalTake {
    const { durationMs } = recoverFloatCapture(this.takeFile(t.id))
    return {...t,chain:effectChainSchema.parse(t.chain),durationMs,recovered:true}
  }
  private async persistWorkspace():Promise<void> {
    await mkdir(this.root,{recursive:true})
    const compact=(t:ArsenalTake)=>({...t,chain:storeEffectChain(t.chain)})
    const value={favorites:this.workspace.favorites??[],draft:this.workspace.draft?{...this.workspace.draft,chain:storeEffectChain(this.workspace.draft.chain)}:null,takes:this.workspace.takes.map(compact),pending:this.currentTake?compact(this.currentTake):null}
    const file=path.join(this.root,'workspace.json'),temp=`${file}.${randomUUID()}.part`
    await writeFile(temp,JSON.stringify(value));await rename(temp,file)
  }
  private takeFile(id:string):string {return path.join(this.root,`${z.string().uuid().parse(id)}.dry.wav`)}
  private async finishQuickTake():Promise<void> {
    if(!this.currentTake)return
    let result:Awaited<ReturnType<AudioHostClient['arsenalQuick']>>
    try{result=await this.host.arsenalQuick({action:'stopRecord'})}catch(e){const pending=this.currentTake;this.currentTake=null;this.workspace.quick={recording:false,looping:false,durationMs:0};try{this.workspace.takes.unshift(this.recoverTake(pending));await this.persistWorkspace()}catch{}throw e}
    this.workspace.takes.unshift({...this.currentTake,durationMs:result.durationMs,sampleRate:result.sampleRate,channels:result.channels,pluginFaults:result.pluginFaults})
    this.currentTake=null;this.workspace.quick={recording:false,looping:false,durationMs:result.durationMs};await this.persistWorkspace()
  }
  async command(input:ArsenalCommand):Promise<ArsenalWorkspace> {
    if(input.action==='exportTake'){
      const take=this.workspace.takes.find(t=>t.id===input.id);if(!take)throw new Error('录音不存在')
      const result=await dialog.showSaveDialog({title:input.wet?'导出效果声音':'导出原始 DI',defaultPath:`${take.name}${input.wet?'-wet':'-DI'}.wav`,filters:[{name:'WAV',extensions:['wav']}]})
      if(result.canceled||!result.filePath)return structuredClone(this.workspace)
      const savePath=result.filePath
      const next=this.busy.catch(()=>undefined).then(async()=>{
        const source=input.wet?await this.render(this.takeFile(take.id),{enabled:true,presetId:null,monitorMode:'wet',chain:effectChainSchema.parse(input.chain??take.chain)},new AbortController().signal,5):this.takeFile(take.id)
        await copyFile(source,savePath)
        return structuredClone(this.workspace)
      })
      this.busy=next;return next
    }
    if(input.action==='exportPreset'){
      const result=await dialog.showSaveDialog({title:'导出预设',defaultPath:`${input.preset.name}.bbtone`,filters:[{name:'BandBuddy 音色',extensions:['bbtone']}]})
      if(result.canceled||!result.filePath)return structuredClone(this.workspace)
      const savePath=result.filePath
      const next=this.busy.catch(()=>undefined).then(async()=>{
        const hashes=(input.preset.chain.plugins??[]).flatMap(p=>p.stateHash?[p.stateHash]:[])
        const pluginStates=hashes.length?await this.host.plugins.exportStates(hashes):undefined
        await writeFile(savePath,JSON.stringify({format:'bandbuddy-tone',version:pluginStates?2:1,name:input.preset.name,tags:input.preset.tags??[],chain:storeEffectChain(input.preset.chain),pluginStates},null,2))
        return structuredClone(this.workspace)
      })
      this.busy=next;return next
    }
    if(input.action==='importPreset'){
      const result=await dialog.showOpenDialog({title:'导入预设',properties:['openFile'],filters:[{name:'BandBuddy 音色',extensions:['bbtone','json']}]})
      if(result.canceled||!result.filePaths[0])return structuredClone(this.workspace)
      const filePath=result.filePaths[0]
      if((await stat(filePath)).size>180*1024*1024)throw new Error('预设文件超过 180 MB')
      const data=z.object({format:z.literal('bandbuddy-tone'),version:z.union([z.literal(1),z.literal(2)]),name:z.string().max(100),tags:z.array(z.string().max(30)).max(20).optional(),chain:effectChainSchema,pluginStates:z.record(z.string(),z.string()).optional()}).parse(JSON.parse(await readFile(filePath,'utf8')))
      const next=this.busy.catch(()=>undefined).then(async()=>{
        if(data.version===2) {
          const states=data.pluginStates??{}
          for(const plugin of data.chain.plugins??[]) if(plugin.stateHash&&!states[plugin.stateHash])throw new Error(`预设缺少插件状态：${plugin.name}`)
          await this.host.plugins.importStates(states)
        }
        this.savePreset(data)
        return structuredClone(this.workspace)
      })
      this.busy=next;return next
    }
    const next=this.busy.catch(()=>undefined).then(async()=>{
      switch(input.action){
        case 'favorite':this.workspace.favorites=[...(this.workspace.favorites??[]).filter(id=>id!==input.id),...(input.value?[z.string().uuid().parse(input.id)]:[])];await this.persistWorkspace();break
        case 'tuner':await this.host.arsenalQuick({action:'tuner',enabled:z.boolean().parse(input.enabled)});break
        case 'workspace':if(this.state.active)this.workspace.quick=await this.host.arsenalQuick({action:'state'});break
        case 'draft':this.workspace.draft={...input.draft,name:z.string().max(100).parse(input.draft.name),chain:effectChainSchema.parse(input.draft.chain)};await this.persistWorkspace();break
        case 'record': {
          if(this.currentTake)throw new Error('快录已开始')
          if(!this.state.active)throw new Error('请先启动监听')
          const chain=effectChainSchema.parse(input.chain);this.validateReferences(chain)
          if(chain.plugins?.length) chain.plugins=await Promise.all(chain.plugins.map(async p=>({...p,stateHash:await this.host.plugins.save(p.instanceId)})))
          this.currentTake={id:randomUUID(),name:z.string().trim().min(1).max(100).parse(input.name),createdAt:new Date().toISOString(),durationMs:0,sampleRate:this.state.sampleRate,channels:1,chain}
          const config=await this.recording.arsenalDeviceConfiguration();this.currentTake.channels=Array.isArray(config.inputChannels)?config.inputChannels.length:1
          await this.persistWorkspace()
          try{this.workspace.quick=await this.host.arsenalQuick({action:'record',path:this.takeFile(this.currentTake.id)});this.currentTake.channels=(this.workspace.quick as {channels?:number}).channels??1;await this.persistWorkspace()}catch(e){this.currentTake=null;await this.persistWorkspace();throw e}break
        }
        case 'stopRecord':await this.finishQuickTake();break
        case 'stopLoop':if(this.state.active)this.workspace.quick=await this.host.arsenalQuick({action:'stopLoop'});break
        case 'loop':{
          const take=this.workspace.takes.find(t=>t.id===input.id);if(!take)throw new Error('录音不存在')
          const start=z.number().min(0).max(take.durationMs).parse(input.startMs),end=z.number().min(start+50).max(Math.min(take.durationMs,start+60000)).parse(input.endMs)
          if(!this.state.active)throw new Error('请先启动监听')
          const output=path.join(this.root,'loop.wav'),ffmpeg=await this.media.tool('ffmpeg');if(!ffmpeg)throw new Error('FFMPEG_MISSING')
          const result=await runProcess(ffmpeg,['-y','-v','error','-ss',String(start/1000),'-i',this.takeFile(take.id),'-t',String((end-start)/1000),'-ar',String(this.state.sampleRate),'-ac','2','-c:a','pcm_f32le',output])
          if(result.code)throw new Error(result.stderr)
          this.workspace.quick=await this.host.arsenalQuick({action:'loop',path:output});break
        }
        case 'deleteTake':{
          if(this.workspace.quick.looping)throw new Error('请先停止 DI 循环')
          const file=this.takeFile(input.id);this.workspace.takes=this.workspace.takes.filter(t=>t.id!==input.id);await this.persistWorkspace();await rm(file,{force:true});break
        }
        case 'assetLink':{
          const link=z.enum(['source','license']).parse(input.link)
          const attribution=this.bundledIrs.get(z.string().regex(/^[a-f0-9]{64}$/).parse(input.id))?.asset.attribution
          if(!attribution)throw new Error('内置 IR 来源不存在')
          await shell.openExternal(link==='source'?attribution.sourceUrl:attribution.licenseUrl);break
        }
        case 'asset':{
          const old=this.asset(input.id);const edit=z.object({name:z.string().trim().min(1).max(100),tags:z.array(z.string().max(30)).max(20),role:z.enum(['amp','pedal','rig','unknown']),favorite:z.boolean(),notes:z.string().max(2000)}).parse(input)
          this.db.sqlite.prepare('INSERT INTO tone_assets(id,json,created_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(old.id,JSON.stringify({...old,...edit}),old.createdAt);break
        }
      }
      return structuredClone(this.workspace)
    });this.busy=next;return next
  }
  stopMonitor():Promise<void> {const next=this.busy.catch(()=>undefined).then(()=>this.stopMonitorNow());this.busy=next;return next}
  private async stopMonitorNow():Promise<void> {
    if(!this.state.active)return
    let failure:unknown
    if(this.currentTake)try{await this.finishQuickTake()}catch(e){failure=e}
    await this.host.stopTest();this.workspace.quick={recording:false,looping:false,durationMs:0}
    this.state={...this.state,active:false,mode:'off',backend:undefined,outputEndpointId:undefined,outputName:undefined,trackId:null,peak:[],outputPeak:0,tunerActive:false,error:failure?String(failure):null};this.emit(this.state)
    if(failure)throw failure
  }
  monitor(mode:MonitorMode,chain:EffectChainSnapshot,trackId?:string):Promise<ArsenalMonitorState> {
    const next=this.busy.catch(()=>undefined).then(async()=>{
      if(mode==='off'){if(!trackId || this.state.trackId===trackId)await this.stopMonitorNow();return this.state}
      if(trackId && !this.db.getRecordingTrack(trackId))throw new Error('录音轨不存在')
      if(this.recording.isActive()||this.occupied())throw new Error('录音或设备测试进行中，请使用录音轨监听控制')
      chain=effectChainSchema.parse(chain);this.validateReferences(chain)
      const structure=effectStructureKey(chain)
      const params = { mode: mode === 'dry' ? 1 : 2, monitorGain: this.monitorGain(trackId) }
      if (this.state.active) {
        const effects = structure === this.structure ? { chain } : { prepared: await this.prepare(chain) }
        const route = { ...this.state, trackId: trackId ?? null }
        checkMonitorRoute(route, this.realtimeRoute())
        this.openingMonitor = route
        try {
          await this.updateLive({ ...params, ...effects })
          this.state = { ...this.state, mode }
        } finally { this.openingMonitor = null }
      } else {
        const config = await this.recording.arsenalDeviceConfiguration(this.realtimeRoute()?.output)
        const effects = await this.prepare(chain)
        const { backend, outputName, outputEndpointId } = config
        const route = { backend, outputEndpointId, trackId: trackId ?? null }
        if (this.recording.isActive() || this.occupied()) throw new Error('录音或设备测试进行中，请使用录音轨监听控制')
        checkMonitorRoute(route, this.realtimeRoute())
        // Expose the pending route as soon as the native host starts opening
        // the device. A simultaneous realtime start must check this route too.
        this.openingMonitor = route
        try {
          const result = await this.host.startTest({ ...config, monitorMode: params.mode, monitorGain: params.monitorGain, effects })
          this.state = { ...this.state, ...result, ...route, active: true, mode, outputName,
            redirectBrowserOutput: requiresBrowserOutputHandoff(backend), error: null }
        } catch (error) {
          if (this.realtimeRoute() && requiresBrowserOutputHandoff(backend)) {
            throw new Error('军火库无法打开音频设备，请尝试 WASAPI 共享模式。' + String(error))
          }
          throw error
        } finally { this.openingMonitor = null }
      }
      this.state={...this.state,trackId:trackId??null};this.structure=structure;this.emit(this.state);return this.state
    });this.busy=next;return next
  }
  async render(source:string,effects:TrackEffects|undefined|null,signal:AbortSignal,tailSeconds=0,clock: { tempo: number; positionMs?: number; beatOffsetMs?: number; pitchSemitones?: number } = { tempo: 120 }):Promise<string> {
    if(!effects?.enabled && !clock.pitchSemitones)return source
    const prepared=effects?.enabled ? await this.prepare(effects.chain) : null,sourceHash=await hashFile(source),key=hash(JSON.stringify([sourceHash,prepared,tailSeconds,clock,'bb-dsp-8-pedals']))
    const root=path.join(this.paths.cacheRoot,'arsenal');await mkdir(root,{recursive:true});const target=path.join(root,`${key}.wav`)
    try{await stat(target);return target}catch{}
    const unique=path.join(root,`${key}-${randomUUID()}`),input=`${unique}.input.wav`,pitchStep=`${unique}.pitch-step.wav`,pitched=`${unique}.pitch.wav`,output=`${unique}.output.wav`,manifest=`${unique}.json`
    try {
      const ffmpeg=await this.media.tool('ffmpeg');if(!ffmpeg)throw new Error('FFMPEG_MISSING')
      const decode=await runProcess(ffmpeg,['-y','-v','error','-i',source,'-ar','48000','-ac','2','-c:a','pcm_f32le',input],{signal});if(decode.code)throw new Error(decode.stderr)
      if (clock.pitchSemitones) {
        // Two valid practice keys can differ by up to 24 semitones. Each
        // native pitch pass accepts one octave; preserve the full difference.
        const pitch = clock.pitchSemitones
        if (!Number.isInteger(pitch) || Math.abs(pitch) > 24) throw new Error('PITCH_SEMITONES_OUT_OF_RANGE')
        if (Math.abs(pitch) > 12) {
          await runSignalsmithPitchShift(this.paths, input, pitchStep, Math.sign(pitch) * 12, signal)
          await runSignalsmithPitchShift(this.paths, pitchStep, pitched, pitch - Math.sign(pitch) * 12, signal)
        } else await runSignalsmithPitchShift(this.paths, input, pitched, pitch, signal)
      }
      const renderedInput = clock.pitchSemitones ? pitched : input
      if (!prepared) { await rename(renderedInput,target); return target }
      const graph = prepared.pluginGraph ? await this.host.plugins.resolveGraph(prepared) : undefined
      await writeFile(manifest,JSON.stringify({input:renderedInput,output,prepared,graph,tailSeconds,tailLimitSeconds:30,...clock}))
      const result=await runProcess(graph ? this.host.plugins.executablePath() : this.paths.audioHostExecutable(),[graph ? '--render' : '--render-effects',manifest],{signal,timeoutMs:30*60*1000});if(result.code)throw new Error(`湿声渲染失败：${result.stderr}`)
      if(signal.aborted)throw new Error('EXPORT_CANCELLED');await rename(output,target);return target
    } finally {await Promise.all([input,pitchStep,pitched,output,manifest].map(p=>rm(p,{force:true})))}
  }
}
