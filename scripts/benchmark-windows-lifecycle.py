"""Time packaged windows and request a taskbar-style close on only the isolated test window."""
from pathlib import Path
import argparse, ctypes as c, ctypes.wintypes as w, tempfile, json, threading, time, os, subprocess
import psutil
import hashlib

USER = c.WinDLL('user32',use_last_error=True)
WNDPROC = c.WINFUNCTYPE(w.BOOL,w.HWND,w.LPARAM)
USER.EnumWindows.argtypes = [WNDPROC,w.LPARAM]
USER.GetWindowThreadProcessId.argtypes = [w.HWND,c.POINTER(w.DWORD)]
USER.IsWindowVisible.argtypes = [w.HWND]
USER.GetClassNameW.argtypes = [w.HWND,w.LPWSTR,c.c_int]
USER.PostMessageW.argtypes = [w.HWND,w.UINT,w.WPARAM,w.LPARAM]

def visible_window(pids):
    found=[]
    @WNDPROC
    def check(hwnd,_):
        pid=w.DWORD()
        USER.GetWindowThreadProcessId(hwnd,c.byref(pid))
        if pid.value in pids and USER.IsWindowVisible(hwnd):
            cls=c.create_unicode_buffer(100)
            USER.GetClassNameW(hwnd,cls,100)
            if cls.value=='Chrome_WidgetWin_1':
                found.append((hwnd,pid.value))
        return True
    USER.EnumWindows(check,0)
    return found

def inventory(root):
    entries={}
    for path in root.rglob('*'):
        if path.is_file() and path.suffix!='.pyc':
            with path.open('rb') as file:
                entries[path.relative_to(root).as_posix()]=hashlib.file_digest(file,'sha256').hexdigest()
    return entries

def run(exe,lyrics,delay_ms,reference):
    folder=Path(tempfile.mkdtemp(prefix='BandBuddy 隔离启动-'))
    env=dict(os.environ,BANDBUDDY_SMOKE='1',BANDBUDDY_SMOKE_INTERACTIVE='1',BANDBUDDY_TEST_ROOT=str(folder),
             BANDBUDDY_AUDIO_HOST=str(folder/'no-audio-host.exe'),ELECTRON_RENDERER_URL='')
    if lyrics:
        env.update(BANDBUDDY_SMOKE_INTERACTIVE='0', BANDBUDDY_SMOKE_TASKBAR_CLOSE='1')
    env.pop('ELECTRON_RUN_AS_NODE',None)
    env.pop('BANDBUDDY_BENCHMARK',None)
    start=time.perf_counter()
    def ms(): return round((time.perf_counter()-start)*1000)
    p=subprocess.Popen([str(exe),'--mute-audio','--disable-audio-output','--use-fake-device-for-media-stream'],
        cwd=folder,env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,creationflags=subprocess.CREATE_NO_WINDOW)
    log={}
    def collect():
        with (folder/'startup.log').open('wb') as f:
            for line in p.stdout:
                f.write(line)
                if line.startswith(b'BAND_BUDDY_STARTUP '):
                    event=json.loads(line.split(b' ',1)[1])
                    log[event['stage']]=dict(process_ms=event['elapsedMs'],wall_ms=ms())
    reader=threading.Thread(target=collect,daemon=True)
    reader.start()
    proc=psutil.Process(p.pid)
    app=None
    while ms()<60000 and p.poll() is None:
        if app is None:
            for candidate in [proc]+proc.children():
                try:
                    if candidate.name().lower()=='bandbuddy.exe':
                        app=candidate
                        log['electron_ms']=ms()
                        break
                except psutil.NoSuchProcess: pass
        if app is not None and app.is_running():
            hits=visible_window({app.pid})
            if hits:
                log.setdefault('visible_ms',ms())
                if lyrics:
                    try:
                        result=json.loads((folder/'appdata/smoke-result.json').read_text(encoding='utf8'))
                        if not result.get('desktopLyrics'): raise RuntimeError(result.get('error','lyrics setup failed'))
                    except (FileNotFoundError,json.JSONDecodeError):
                        time.sleep(.05)
                        continue
                    log['hidden_lyrics']=True
                if ms()-log['visible_ms']>=delay_ms:
                    if reference:
                        want=inventory(reference)
                        got=inventory(Path(app.exe()).parent)
                        log['verified_payload_files']=len(want)
                        log['mismatches']=[k for k in set(got)|set(want) if want.get(k)!=got.get(k)]
                    hwnd,pid=hits[0]
                    # Revalidate ownership immediately before sending WM_SYSCOMMAND / SC_CLOSE.
                    check=w.DWORD()
                    USER.GetWindowThreadProcessId(hwnd,c.byref(check))
                    if check.value!=app.pid or not app.is_running(): raise RuntimeError('window changed')
                    log['request_ms']=ms()
                    children=app.children(recursive=True)
                    if not USER.PostMessageW(hwnd,0x0112,0xF060,0): raise c.WinError(c.get_last_error())
                    break
        time.sleep(.02)
    if 'request_ms' not in log: raise RuntimeError((str(folder),log,p.poll()))
    try:
        app.wait(18)
        log['closed_ms']=ms()-log['request_ms']
        log['exit']=p.wait(10)
        log['launcher_exit_ms']=ms()-log['request_ms']
    except (psutil.TimeoutExpired,subprocess.TimeoutExpired):
        log['timeout']=True
    reader.join(1)
    log['children_left']=sum(child.is_running() for child in children)
    log['executable']=exe.name
    print(json.dumps(log),flush=True)
    if log.get('mismatches') or log.get('timeout') or log.get('exit')!=0 or log['children_left']: raise RuntimeError(str(folder))

if __name__=='__main__':
    ap=argparse.ArgumentParser()
    ap.add_argument('exes',type=Path,nargs='+')
    ap.add_argument('--runs',type=int,default=1)
    ap.add_argument('--lyrics',action='store_true',help='Create and hide lyrics before closing the main window')
    ap.add_argument('--delay-ms',type=int,default=2000)
    ap.add_argument('--verify-payload',type=Path,help='Compare extracted files to the built folder before closing')
    opt=ap.parse_args()
    for i in range(opt.runs):
        for path in opt.exes: run(path.resolve(strict=True),opt.lyrics,opt.delay_ms,opt.verify_payload)
