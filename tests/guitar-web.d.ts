// Interfaces exercised by the website tests. The standalone browser modules
// and their vendored reader are served as JavaScript, outside the desktop build.
declare namespace WebGuitar {
  interface Event { start: number, end: number }
  interface Note extends Event {
    midi: number, symbol?: string, velocity?: number, sourceId?: number
    dead?: boolean, palmMute?: boolean, vibrato?: boolean
    bend?: { at: number, semitones: number }[]
  }
  interface Beat { start: number, voice: number, duration: number, keys: number[] }
  interface Bar extends Event {
    number: number, tempos?: { start: number, bpm: number }[], chord?: string, drumBeats?: Beat[]
  }
  interface Track { name: string, duration: number, notes: Note[], bars: Bar[], kind?: string }
  interface Indexed extends Track { measures: Bar[], lastFret: number }
  interface Part { track: { notes: Event[] }, distortion?: number, guitar?: boolean }
}

declare module '*/site/guitar/demo.js' {
  type Backing = { name: string, notes: WebGuitar.Note[], visual: WebGuitar.Track }
  export const demo: { tracks: [WebGuitar.Track, WebGuitar.Track], backing: [Backing, Backing] }
}

declare module '*/site/guitar/music.js' {
  type Marker = { string: number, fret: number, kind: string, label: string, dim?: boolean }
  type Scale = { root: number, degree: (midi: number) => string }
  export function drumKey(midi: number): { step: number, target: string, name: string, symbol: string }
  export function indexTrack<T extends { notes: WebGuitar.Note[] }>(track: T): WebGuitar.Indexed
  export function activeAt(track: WebGuitar.Indexed, time: number): WebGuitar.Note[]
  export function bendAt(note: WebGuitar.Event & Pick<WebGuitar.Note, 'bend'>, time: number): number
  export function fretAt(note: WebGuitar.Event & { fret: number, slideTo?: number }, time: number): number
  export function focusAt(track: WebGuitar.Indexed, active: object[], time: number, width: number, previous?: [number, number] | null): [number, number]
  export function analysis(track: WebGuitar.Indexed, bar: { chord?: string }, key: string, overlay: string, anchor: number): Scale
  export function pitch(midi: number): string
  export function markersFor(track: WebGuitar.Indexed, focus: number[], range: string, active: WebGuitar.Note[],
    time: number, scale: Scale, mode: string, label: (midi: number, fret: number) => string, lastFret?: number): Marker[]
}

declare module '*/site/guitar/drum-score.js' {
  export function planDrumBar(bar: WebGuitar.Bar): {
    groups: { down: boolean, events: [WebGuitar.Beat, ...WebGuitar.Beat[]] }[], split: boolean
  }
}

declare module '*/site/guitar/player.js' {
  import Part = WebGuitar.Part
  export class Player {
    time: number
    distortion: number
    track: WebGuitar.Track
    selected: Part
    parts: Part[]
    visible: Part[]
    guitars: Part[]
    activeParts: Part[]
    voices: Set<{ when: number, note: WebGuitar.Note }>
    origin?: number
    loop?: WebGuitar.Event
    load(guitars: WebGuitar.Indexed[], backing?: { name: string, notes: WebGuitar.Event[] }[]): void
    select(index: number): void
    seek(time: number): void
    setEnsemble(all: boolean): void
    setDistortion(value: number): void
    setSpeed(value: number): void
    tick(): void
    restart(): void
    sound(part: Part, note: WebGuitar.Event, time: number): void
    startPart(part: Part): void
  }
}

declare module '*/site/guitar/vendor/alphaTab.js' {
  interface Score { tracks: { playbackInfo: { volume: number, balance: number } }[] }
  export class Settings {}
  export const importer: { ScoreLoader: { loadAlphaTex(text: string): Score } }
  export const exporter: { Gp7Exporter: new () => { export(score: Score, settings: Settings): Uint8Array } }
}

declare module '*/site/guitar/score.js' {
  interface ParsedTrack { name: string, staff: unknown }
  interface Score { title: string, tracks: ParsedTrack[] }
  export function parseScore(data: Uint8Array): Score
  export function buildTrack(track: ParsedTrack): WebGuitar.Track
  export function buildSong(score: Score): {
    title: string, tracks: WebGuitar.Track[], backing: { notes: WebGuitar.Note[], visual?: WebGuitar.Track }[]
  }
}
