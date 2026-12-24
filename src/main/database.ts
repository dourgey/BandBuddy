import { resumeLabel } from '@shared/practice-training.js'
import { trackEffectsSchema } from '@shared/arsenal.js'
import { normalizeSongEq } from '@shared/equalizer.js'
import Database from 'better-sqlite3'
import { sql } from 'drizzle-orm'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { DEFAULT_APPEARANCE, normalizeAppearance } from '@shared/appearance.js'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  GUITAR_SPLIT_STEMS,
  VOCAL_SPLIT_STEMS,
  normalizeSelectedStemForVocalMode,
  type VocalModelId,
  type VocalSplitCompleted,
  LEGACY_STEM_ORDER,
  FOUR_STEM_ORDER,
  createDefaultRecordingAudioSettings,
  createDefaultPracticeState,
  normalizeSelectedStemForGuitarMode,
  normalizeTrackOrder,
  normalizeTrackStates,
  type AppSettings,
  type GuitarSplitStatus,
  type GuitarSeparationQuality,
  type JobRecord,
  type JobStatus,
  type MusicalKeyAnalysis,
  type MusicalKeySource,
  type PlaybackSong,
  type PracticeState,
  type RecordingTake,
  type RecordingDeviceSnapshot,
  type RecordingTrackState,
  type SongDetail,
  type SongStatus,
  type SongSummary,
  type StemRecord,
  type StemStorageFormat,
  type StemType
} from '@shared/domain.js'
import { parseLyrics } from '@shared/lyrics.js'
import { RUNTIME_SOURCE_PRESETS } from '@shared/runtime-sources.js'
import { finishedStatuses } from './job-state.js'
import type {
  RehearsalItem,
  RehearsalRecordingTake,
  RehearsalRecordingTrackState,
  RehearsalRevision,
  RehearsalRevisionSnapshot,
  RehearsalSetDetail,
  RehearsalSetSummary,
  SaveRehearsalRequest
} from '@shared/rehearsal.js'

export const RUNNING_JOB_STATUSES: readonly JobStatus[] = ['preparing', 'separating', 'transcribing', 'postprocessing', 'cancelling']
export const RUNNING_JOB_STATUS_PARAMS = RUNNING_JOB_STATUSES.map(() => '?').join(', ')
const ACTIVE_JOB_CONDITION = `status IN ('queued', 'blockedRuntime', ${RUNNING_JOB_STATUS_PARAMS})`

// The startup probe and repair must agree. Old interrupted attempts are history,
// not evidence that a new run or an already playable version needs repair.
export const INTERRUPTED_SONG_IDS = `
  SELECT song.id FROM jobs AS job JOIN songs AS song ON song.id = job.song_id
  WHERE job.status = 'interrupted'
    AND job.rowid = (SELECT rowid FROM jobs WHERE song_id = song.id AND type = job.type
      ORDER BY created_at DESC, rowid DESC LIMIT 1)
    AND (
      (song.active_separation_id IS NULL AND job.type IN ('separate', 'normalizeStems')
        AND (song.status != 'failed' OR song.phase IS NOT '任务已中断'))
      OR (song.active_separation_id IS NOT NULL AND job.type IN ('guitarSplit', 'vocalSplit')
        AND COALESCE(json_extract(job.payload_json, '$.baseSeparationId'), song.active_separation_id) = song.active_separation_id
        AND (song.status != 'ready' OR song.progress != 1 OR song.phase = '基础分轨可练习，细分处理中')
        AND NOT EXISTS (SELECT 1 FROM jobs WHERE song_id = song.id AND type IN ('guitarSplit', 'vocalSplit')
          AND status IN ('queued', 'blockedRuntime') AND json_extract(payload_json, '$.baseSeparationId') = song.active_separation_id))
    )
`

/** Only serializable paths are needed by the database and its startup worker. */
export interface DatabasePaths {
  databasePath: string
  backupRoot: string
  defaultLibraryRoot: string
  pythonRoot: string
  modelRoot: string
}

export interface DatabaseOpenOptions {
  prepared?: boolean
}

interface SongRow {
  id: string
  title: string
  artist: string
  source_rel_path: string | null
  source_hash: string | null
  source_format: string | null
  video_rel_path: string | null
  duration_ms: number
  sample_rate: number | null
  channels: number | null
  artwork_rel_path: string | null
  favorite: number
  status: SongStatus
  progress: number
  phase: string | null
  bpm: number | null
  beat_offset_ms: number
  musical_key: string | null
  musical_key_source: MusicalKeySource | null
  key_analysis_json: string | null
  time_signature: string | null
  lyrics_lrc: string | null
  lyrics_file_name: string | null
  active_separation_id: string | null
  created_at: string
  updated_at: string
  last_practiced_at: string | null
}

interface StemRow {
  num_frames: number | null
  encoding_gain: number
  refinement_id: string | null
  name: string | null
  id: string
  song_id: string
  separation_id: string
  type: StemType
  rel_path: string
  peaks_rel_path: string | null
  duration_ms: number
  sample_rate: number
  channels: number
}

interface JobRow {
  score_project_id?: string | null
  id: string
  song_id: string | null
  type: JobRecord['type']
  status: JobStatus
  phase: string
  progress: number
  payload_json: string
  error_code: string | null
  error_message: string | null
  created_at: string
  started_at: string | null
  finished_at: string | null
}

interface RecordingTakeRow {
  id: string
  song_id: string
  recording_track_id: string | null
  name: string
  source_rel_path: string
  preview_rel_path: string
  peaks_rel_path: string | null
  duration_ms: number
  start_position_ms: number
  end_position_ms: number
  playback_rate: number
  pitch_semitones: number
  sample_rate: number
  channels: number
  alignment_offset_ms: number
  backend: RecordingTake['backend']
  input_device_name: string
  input_channels_json: string
  device_snapshot_json: string
  interrupted: number
  created_at: string
}

interface RecordingTrackRow {
  effects_json?: string | null
  id: string
  song_id: string
  name: string
  active_take_id: string | null
  gain_db: number
  muted: number
  solo: number
  sort_order: number
  created_at: string
  updated_at: string
}

interface RehearsalSetRow {
  id: string
  name: string
  created_at: string
  updated_at: string
  last_opened_at: string | null
}

interface RehearsalItemRow {
  id: string
  rehearsal_id: string
  kind: RehearsalItem['kind']
  song_id: string | null
  title_snapshot: string
  artist_snapshot: string
  duration_ms: number
  sort_order: number
}

interface RehearsalRevisionRow {
  id: string
  rehearsal_id: string
  fingerprint: string
  snapshot_json: string
  created_at: string
}

interface RehearsalRecordingTrackRow {
  id: string
  rehearsal_id: string
  name: string
  active_take_id: string | null
  gain_db: number
  muted: number
  solo: number
  sort_order: number
  created_at: string
  updated_at: string
}

interface RehearsalRecordingTakeRow {
  id: string
  rehearsal_id: string
  recording_track_id: string
  revision_id: string
  timeline_fingerprint: string
  name: string
  source_rel_path: string
  preview_rel_path: string
  duration_ms: number
  start_position_ms: number
  end_position_ms: number
  sample_rate: number
  channels: number
  alignment_offset_ms: number
  input_device_name: string
  input_channels_json: string
  device_snapshot_json: string
  interrupted: number
  created_at: string
}

export interface StoredRecordingTakeInput {
  id?: string
  songId: string
  recordingTrackId: string
  name: string
  sourceRelPath: string
  previewRelPath: string
  peaksRelPath: string | null
  durationMs: number
  startPositionMs: number
  endPositionMs: number
  playbackRate: number
  pitchSemitones: number
  sampleRate: number
  channels: number
  alignmentOffsetMs: number
  backend: RecordingTake['backend']
  inputDeviceName: string
  inputChannels: number[]
  deviceSnapshot: RecordingDeviceSnapshot
  interrupted?: boolean
}

export interface StoredRehearsalRecordingTakeInput {
  id?: string
  rehearsalId: string
  recordingTrackId: string
  revisionId: string
  timelineFingerprint: string
  name: string
  sourceRelPath: string
  previewRelPath: string
  durationMs: number
  startPositionMs: number
  endPositionMs: number
  sampleRate: number
  channels: number
  alignmentOffsetMs: number
  inputDeviceName: string
  inputChannels: number[]
  deviceSnapshot: RecordingDeviceSnapshot
  interrupted?: boolean
}

export interface CreateSongInput {
  title: string
  artist: string
  sourceRelPath: string | null
  sourceHash: string | null
  sourceFormat: string | null
  durationMs: number
  sampleRate: number | null
  channels: number | null
  artworkRelPath: string | null
  status: SongStatus
  phase?: string | null
}

export interface StoredStemInput {
  numFrames?: number
  encodingGain?: number
  refinementId?: string
  name?: string | null
  id?: string
  type: StemType
  relPath: string
  peaksRelPath: string | null
  durationMs: number
  sampleRate: number
  channels: number
}

export interface GuitarSplitJobPayload {
  candidate?: boolean
  environmentRepairs?: number
  sourceRelPath: string
  storageFormat: StemStorageFormat
  guitarQuality?: GuitarSeparationQuality
  baseSeparationId: string
  expectedActiveSeparationId: string
  baseEncodingGain: number
  targetDurationMs: number
  retry?: number
  deviceOverride?: 'cuda' | 'mps' | 'cpu'
  enableGuitarSplitOnSuccess?: boolean
}

export interface VocalSplitJobPayload {
  candidate?: boolean
  sourceRelPath: string
  baseSeparationId: string
  inputStemId: string
  inputSha256: string
  modelId: VocalModelId
  storageFormat: StemStorageFormat
  enableVocalSplitOnSuccess?: boolean
  retry?: number
  deviceOverride?: 'cuda' | 'mps' | 'cpu'
  environmentRepairs?: number
}

export const DATABASE_MIGRATIONS = [
  `
    CREATE TABLE IF NOT EXISTS songs (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      artist TEXT NOT NULL DEFAULT '',
      source_rel_path TEXT,
      source_hash TEXT,
      source_format TEXT,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      sample_rate INTEGER,
      channels INTEGER,
      artwork_rel_path TEXT,
      favorite INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'queued',
      progress REAL NOT NULL DEFAULT 0,
      phase TEXT,
      bpm INTEGER,
      musical_key TEXT,
      time_signature TEXT,
      active_separation_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_practiced_at TEXT
    );
    CREATE INDEX IF NOT EXISTS songs_source_hash_idx ON songs(source_hash);
    CREATE INDEX IF NOT EXISTS songs_updated_at_idx ON songs(updated_at DESC);

    CREATE TABLE IF NOT EXISTS separation_runs (
      id TEXT PRIMARY KEY,
      song_id TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
      model_name TEXT NOT NULL,
      model_revision TEXT NOT NULL,
      device TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS stems (
      id TEXT PRIMARY KEY,
      song_id TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
      separation_id TEXT NOT NULL REFERENCES separation_runs(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      peaks_rel_path TEXT,
      duration_ms INTEGER NOT NULL,
      sample_rate INTEGER NOT NULL,
      channels INTEGER NOT NULL,
      UNIQUE(separation_id, type)
    );

    CREATE TABLE IF NOT EXISTS practice_states (
      song_id TEXT PRIMARY KEY REFERENCES songs(id) ON DELETE CASCADE,
      state_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS track_states (
      song_id TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
      stem_type TEXT NOT NULL,
      gain_db REAL NOT NULL DEFAULT 0,
      muted INTEGER NOT NULL DEFAULT 0,
      solo INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(song_id, stem_type)
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      song_id TEXT REFERENCES songs(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      phase TEXT NOT NULL DEFAULT '',
      progress REAL NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL DEFAULT '{}',
      error_code TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS jobs_status_created_idx ON jobs(status, created_at);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `,
  `
    ALTER TABLE songs ADD COLUMN beat_offset_ms REAL NOT NULL DEFAULT 0;
  `,
  `
    CREATE TABLE IF NOT EXISTS recording_takes (
      id TEXT PRIMARY KEY,
      song_id TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      source_rel_path TEXT NOT NULL,
      preview_rel_path TEXT NOT NULL,
      peaks_rel_path TEXT,
      duration_ms INTEGER NOT NULL,
      start_position_ms REAL NOT NULL,
      end_position_ms REAL NOT NULL,
      playback_rate REAL NOT NULL,
      sample_rate INTEGER NOT NULL,
      channels INTEGER NOT NULL,
      alignment_offset_ms REAL NOT NULL DEFAULT 0,
      backend TEXT NOT NULL,
      input_device_name TEXT NOT NULL DEFAULT '',
      input_channels_json TEXT NOT NULL DEFAULT '[]',
      interrupted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS recording_takes_song_created_idx ON recording_takes(song_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS recording_track_states (
      song_id TEXT PRIMARY KEY REFERENCES songs(id) ON DELETE CASCADE,
      active_take_id TEXT REFERENCES recording_takes(id) ON DELETE SET NULL,
      gain_db REAL NOT NULL DEFAULT 0,
      muted INTEGER NOT NULL DEFAULT 0,
      solo INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `,
  `
    ALTER TABLE recording_takes ADD COLUMN device_snapshot_json TEXT NOT NULL DEFAULT '{}';
  `,
  `
    CREATE TABLE IF NOT EXISTS recording_tracks (
      id TEXT PRIMARY KEY,
      song_id TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      active_take_id TEXT REFERENCES recording_takes(id) ON DELETE SET NULL,
      gain_db REAL NOT NULL DEFAULT 0,
      muted INTEGER NOT NULL DEFAULT 0,
      solo INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(song_id, sort_order)
    );
    CREATE INDEX IF NOT EXISTS recording_tracks_song_order_idx ON recording_tracks(song_id, sort_order);

    INSERT OR IGNORE INTO recording_tracks(
      id, song_id, name, active_take_id, gain_db, muted, solo, sort_order, created_at, updated_at
    )
    SELECT song_id, song_id, '录音轨 1', active_take_id, gain_db, muted, solo, 0, updated_at, updated_at
    FROM recording_track_states;

    ALTER TABLE recording_takes ADD COLUMN recording_track_id TEXT REFERENCES recording_tracks(id) ON DELETE CASCADE;
    UPDATE recording_takes
    SET recording_track_id = song_id
    WHERE recording_track_id IS NULL
      AND song_id IN (SELECT id FROM recording_tracks);
    CREATE INDEX IF NOT EXISTS recording_takes_track_created_idx ON recording_takes(recording_track_id, created_at DESC);
  `,
  `
    ALTER TABLE songs ADD COLUMN lyrics_lrc TEXT;
    ALTER TABLE songs ADD COLUMN lyrics_file_name TEXT;
  `,
  `
    CREATE TABLE IF NOT EXISTS rehearsal_sets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_opened_at TEXT
    );
    CREATE INDEX IF NOT EXISTS rehearsal_sets_updated_idx ON rehearsal_sets(updated_at DESC);

    CREATE TABLE IF NOT EXISTS rehearsal_items (
      id TEXT PRIMARY KEY,
      rehearsal_id TEXT NOT NULL REFERENCES rehearsal_sets(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN ('song', 'transition')),
      song_id TEXT REFERENCES songs(id) ON DELETE SET NULL,
      title_snapshot TEXT NOT NULL DEFAULT '',
      artist_snapshot TEXT NOT NULL DEFAULT '',
      duration_ms INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL,
      UNIQUE(rehearsal_id, sort_order)
    );
    CREATE INDEX IF NOT EXISTS rehearsal_items_set_order_idx ON rehearsal_items(rehearsal_id, sort_order);

    CREATE TABLE IF NOT EXISTS rehearsal_revisions (
      id TEXT PRIMARY KEY,
      rehearsal_id TEXT NOT NULL REFERENCES rehearsal_sets(id) ON DELETE CASCADE,
      fingerprint TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(rehearsal_id, fingerprint)
    );

    CREATE TABLE IF NOT EXISTS rehearsal_recording_tracks (
      id TEXT PRIMARY KEY,
      rehearsal_id TEXT NOT NULL REFERENCES rehearsal_sets(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      active_take_id TEXT,
      gain_db REAL NOT NULL DEFAULT 0,
      muted INTEGER NOT NULL DEFAULT 0,
      solo INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(rehearsal_id, sort_order)
    );

    CREATE TABLE IF NOT EXISTS rehearsal_recording_takes (
      id TEXT PRIMARY KEY,
      rehearsal_id TEXT NOT NULL REFERENCES rehearsal_sets(id) ON DELETE CASCADE,
      recording_track_id TEXT NOT NULL REFERENCES rehearsal_recording_tracks(id) ON DELETE CASCADE,
      revision_id TEXT NOT NULL REFERENCES rehearsal_revisions(id) ON DELETE CASCADE,
      timeline_fingerprint TEXT NOT NULL,
      name TEXT NOT NULL,
      source_rel_path TEXT NOT NULL,
      preview_rel_path TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      start_position_ms REAL NOT NULL,
      end_position_ms REAL NOT NULL,
      sample_rate INTEGER NOT NULL,
      channels INTEGER NOT NULL,
      alignment_offset_ms REAL NOT NULL DEFAULT 0,
      input_device_name TEXT NOT NULL DEFAULT '',
      input_channels_json TEXT NOT NULL DEFAULT '[]',
      device_snapshot_json TEXT NOT NULL DEFAULT '{}',
      interrupted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rehearsal_takes_track_created_idx
      ON rehearsal_recording_takes(recording_track_id, created_at DESC);
  `,
  `
    ALTER TABLE recording_takes ADD COLUMN pitch_semitones INTEGER NOT NULL DEFAULT 0;
  `,
  `
    ALTER TABLE songs ADD COLUMN key_analysis_json TEXT;
    ALTER TABLE songs ADD COLUMN musical_key_source TEXT CHECK(musical_key_source IN ('detected', 'manual'));
    UPDATE songs SET musical_key_source = 'manual' WHERE musical_key IS NOT NULL;
  `,
  `
    ALTER TABLE songs ADD COLUMN video_rel_path TEXT;
  `,
  `ALTER TABLE stems ADD COLUMN name TEXT;`,
  `CREATE TABLE tone_assets(id TEXT PRIMARY KEY,json TEXT NOT NULL,created_at TEXT NOT NULL);
   CREATE TABLE arsenal_presets(id TEXT PRIMARY KEY,json TEXT NOT NULL,updated_at TEXT NOT NULL);
   ALTER TABLE recording_tracks ADD COLUMN effects_json TEXT;
   ALTER TABLE recording_takes ADD COLUMN effects_snapshot_json TEXT;`,
  `CREATE INDEX IF NOT EXISTS songs_library_order_idx ON songs(COALESCE(last_practiced_at, updated_at) DESC, id);
   CREATE INDEX IF NOT EXISTS songs_recent_order_idx ON songs(last_practiced_at DESC, id);
   CREATE INDEX IF NOT EXISTS jobs_song_type_created_idx ON jobs(song_id, type, created_at DESC);`,
  `ALTER TABLE stems ADD COLUMN num_frames INTEGER;
   ALTER TABLE stems ADD COLUMN encoding_gain REAL NOT NULL DEFAULT 1;
   ALTER TABLE stems ADD COLUMN refinement_id TEXT;
   CREATE TABLE stem_refinements (
     id TEXT PRIMARY KEY,
     song_id TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
     base_separation_id TEXT NOT NULL REFERENCES separation_runs(id) ON DELETE CASCADE,
     stem_group TEXT NOT NULL,
     input_stem_id TEXT NOT NULL,
     input_sha256 TEXT NOT NULL,
     model_id TEXT NOT NULL,
     manifest_json TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
   CREATE INDEX stem_refinements_base_idx ON stem_refinements(base_separation_id, stem_group);`,
  `CREATE TABLE score_projects (id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL);
   CREATE TABLE score_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   ALTER TABLE jobs ADD COLUMN score_project_id TEXT;
   CREATE INDEX jobs_score_project_idx ON jobs(score_project_id);`,
  `CREATE INDEX IF NOT EXISTS jobs_created_idx ON jobs(created_at);`,
  `CREATE INDEX songs_favorite_order_idx ON songs(COALESCE(last_practiced_at, updated_at) DESC, id)
     WHERE favorite = 1;
   CREATE INDEX songs_processing_order_idx ON songs(COALESCE(last_practiced_at, updated_at) DESC, id)
     WHERE status IN ('blockedRuntime', 'queued', 'processing');
   ALTER TABLE songs ADD COLUMN library_search_text TEXT;
   DROP INDEX IF EXISTS songs_library_order_idx;
   CREATE INDEX songs_library_order_idx ON songs(COALESCE(last_practiced_at, updated_at) DESC, id, library_search_text);
   CREATE INDEX songs_search_pending_idx ON songs(library_search_text) WHERE library_search_text IS NULL;
   CREATE TRIGGER songs_search_invalidate AFTER UPDATE OF title, artist ON songs
     WHEN OLD.title IS NOT NEW.title OR OLD.artist IS NOT NEW.artist
     BEGIN UPDATE songs SET library_search_text = NULL WHERE rowid = NEW.rowid; END;`,
  // The two existing v16 databases shipped different changes. Apply both
  // idempotently so either history upgrades without rewriting user data.
  `CREATE TABLE IF NOT EXISTS song_beats (song_id TEXT PRIMARY KEY REFERENCES songs(id) ON DELETE CASCADE, grid_json TEXT NOT NULL);
   CREATE INDEX IF NOT EXISTS jobs_created_idx ON jobs(created_at);`

]

function parseKeyAnalysis(value: string | null): MusicalKeyAnalysis | null {
  if (!value) return null
  try {
    const analysis = JSON.parse(value) as MusicalKeyAnalysis
    if (!analysis || typeof analysis.label !== 'string' || typeof analysis.confidence !== 'number' || !Array.isArray(analysis.candidates) || !Array.isArray(analysis.segments)) return null
    return analysis
  } catch {
    return null
  }
}

function parseDeviceSnapshot(row: RecordingTakeRow): RecordingDeviceSnapshot {
  let saved: Partial<RecordingDeviceSnapshot> = {}
  try { saved = JSON.parse(row.device_snapshot_json || '{}') as Partial<RecordingDeviceSnapshot> } catch { /* use legacy columns */ }
  const inputChannels = Array.isArray(saved.inputChannels)
    ? saved.inputChannels
    : JSON.parse(row.input_channels_json) as number[]
  return {
    backend: saved.backend ?? row.backend,
    ...(Number.isFinite(saved.initialAlignmentOffsetMs) ? { initialAlignmentOffsetMs: saved.initialAlignmentOffsetMs } : {}),
    ...(saved.segment ? { segment: saved.segment } : {}),
    ...(saved.compactRecording ? { compactRecording: true, clockCorrectionRatio: saved.clockCorrectionRatio ?? 1 } : {}),
    inputDeviceId: saved.inputDeviceId ?? '',
    inputDeviceName: saved.inputDeviceName ?? row.input_device_name,
    outputDeviceId: saved.outputDeviceId ?? '',
    outputDeviceName: saved.outputDeviceName ?? '',
    inputChannels,
    sampleRate: saved.sampleRate ?? row.sample_rate,
    bufferFrames: saved.bufferFrames ?? 0,
    latencyMs: saved.latencyMs ?? 0,
    splitDevices: saved.splitDevices ?? false,
    softwareMonitoring: saved.softwareMonitoring ?? false,
    ...(saved.pluginFaults ? { pluginFaults: saved.pluginFaults } : {}),
    ...(saved.audioDiagnostics ? { audioDiagnostics: saved.audioDiagnostics } : {}),
    ...(saved.originalCaptureRelPath ? { originalCaptureRelPath: saved.originalCaptureRelPath } : {})
  }
}

export interface LibraryPageRequest {
  query?: string
  filter?: 'all' | 'favorite' | 'processing' | 'recent'
  offset?: number
  limit?: number
}

export interface LibraryPageResult {
  items: SongSummary[]
  total: number
  offset: number
  limit: number
}

const SUMMARY_COLUMNS = 'id, title, artist, duration_ms, artwork_rel_path, favorite, status, progress, phase, active_separation_id, created_at, updated_at, last_practiced_at'
const LIBRARY_ORDER = 'COALESCE(last_practiced_at, updated_at) DESC, id'
const RECENT_ORDER = 'last_practiced_at DESC, id'
const LIBRARY_SEARCH_SCHEMA_VERSION = 17

export class BandBuddyDatabase {
  readonly sqlite: Database.Database
  readonly orm: BetterSQLite3Database

  constructor(private readonly paths: DatabasePaths, options: DatabaseOpenOptions = {}) {
    this.sqlite = options.prepared
      ? new Database(paths.databasePath, { fileMustExist: true })
      : new Database(paths.databasePath)
    try {
      this.orm = drizzle(this.sqlite)
      this.sqlite.pragma('journal_mode = WAL')
      this.sqlite.pragma('foreign_keys = ON')
      this.sqlite.pragma('busy_timeout = 5000')
      // Read frequently scanned pages directly from the OS cache. SQLite maps
      // only existing pages and can fall back to ordinary reads.
      this.sqlite.pragma('mmap_size = 67108864')
      this.sqlite.function('bb_casefold', { deterministic: true }, (value: unknown) => String(value ?? '').toLocaleLowerCase())
      this.sqlite.function('bb_lower', { deterministic: true }, (value: unknown) => String(value ?? '').toLowerCase())
      if (options.prepared) this.assertPreparedSchema()
      else {
        this.backupBeforeMigrate()
        this.migrate()
        this.recoverInterruptedJobs()
      }
    } catch (error) {
      this.sqlite.close()
      throw error
    }
  }

  private assertPreparedSchema(): void {
    const hasVersion = this.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'").get()
    if (!hasVersion) throw new Error('DATABASE_PREPARATION_REQUIRED')
    const version = this.sqlite.prepare('SELECT COUNT(*) AS count, MIN(version) AS first, MAX(version) AS latest FROM schema_version').get() as { count: number; first: number | null; latest: number | null }
    if (version.count !== DATABASE_MIGRATIONS.length || version.first !== 1 || version.latest !== DATABASE_MIGRATIONS.length) {
      throw new Error('DATABASE_PREPARATION_REQUIRED')
    }
  }

  private backupBeforeMigrate(): void {
    const hasVersion = this.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'").get()
    if (!hasVersion) return
    const current = this.sqlite.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_version').get() as { version: number }
    if (current.version >= DATABASE_MIGRATIONS.length) return
    mkdirSync(this.paths.backupRoot, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backup = path.join(this.paths.backupRoot, `bandbuddy-${stamp}-${randomUUID().slice(0, 8)}.db`)
    // SQLite reads a consistent snapshot including committed WAL pages. A file
    // copy of only the main .db silently omits those pages after an interrupted run.
    try { this.sqlite.prepare('VACUUM INTO ?').run(backup) }
    catch (error) { try { unlinkSync(backup) } catch { /* no partial snapshot */ }; throw error }
    try {
      const backups = readdirSync(this.paths.backupRoot)
        .filter((name) => /^bandbuddy-.*\.db$/.test(name))
        .map((name) => ({ name, time: statSync(path.join(this.paths.backupRoot, name)).mtimeMs }))
        .sort((a, b) => b.time - a.time)
      for (const old of backups.slice(3)) {
        try { unlinkSync(path.join(this.paths.backupRoot, old.name)) } catch { /* A retained backup does not invalidate the new snapshot. */ }
      }
    } catch { /* Read permissions on old backups must not prevent migration. */ }
  }

  private migrate(): void {
    this.orm.run('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    const current = this.orm.get<{ version: number }>('SELECT COALESCE(MAX(version), 0) AS version FROM schema_version')
    DATABASE_MIGRATIONS.forEach((migration, index) => {
      const version = index + 1
      if (version <= current.version) return
      this.orm.transaction((transaction) => {
        // Let SQLite parse trigger bodies, whose internal semicolons aren't
        // statement boundaries. This connection shares the ORM transaction.
        this.sqlite.exec(migration)
        if (version >= LIBRARY_SEARCH_SCHEMA_VERSION) this.refreshSongSearch()
        transaction.run(sql`INSERT INTO schema_version(version, applied_at) VALUES (${version}, ${new Date().toISOString()})`)
      })
    })
  }

  private recoverInterruptedJobs(): void {
    const now = new Date().toISOString()
    this.sqlite.prepare(`
      UPDATE jobs SET status = 'interrupted', phase = '应用异常退出，可重新尝试',
        error_code = 'APP_INTERRUPTED', error_message = '应用在任务完成前退出', finished_at = ?
      WHERE status IN (${RUNNING_JOB_STATUS_PARAMS})
    `).run(now, ...RUNNING_JOB_STATUSES)
    this.sqlite.prepare(`
      UPDATE songs SET
        status = CASE WHEN active_separation_id IS NULL THEN 'failed' ELSE 'ready' END,
        progress = CASE WHEN active_separation_id IS NULL THEN progress ELSE 1 END,
        phase = CASE WHEN active_separation_id IS NULL THEN '任务已中断' ELSE '细分未完成，基础分轨可继续' END,
        updated_at = ?
      WHERE id IN (${INTERRUPTED_SONG_IDS})
    `).run(now)
  }

  close(): void {
    this.sqlite.close()
  }

  defaultSettings(): AppSettings {
    return {
      libraryRoot: this.paths.defaultLibraryRoot,
      runtimeRoot: this.paths.pythonRoot,
      modelRoot: this.paths.modelRoot,
      debugMode: false,
      appearance: { ...DEFAULT_APPEARANCE },
      desktopLyricsTextColor: '#fff0a8',
      desktopLyricsBackgroundColor: '#171410',
      desktopLyricsBold: true,
      desktopLyricsFontSize: 24,
      desktopLyricsBackgroundTransparency: 20,
      preferredDevice: 'auto',
      audioOutputDeviceId: '',
      latencyMode: 'balanced',
      recordingAudio: createDefaultRecordingAudioSettings(),
      keepSource: true,
      closeToTrayWhileWorking: true,
      highQualityStems: false,
      guitarSeparationQuality: 'balanced',
      vocalSeparationQuality: 'fast',
      network: {
        proxyMode: 'system',
        proxyUrl: '',
        ...RUNTIME_SOURCE_PRESETS.china
      }
    }
  }

  getSettings(): AppSettings {
    const row = this.sqlite.prepare("SELECT value_json FROM settings WHERE key = 'app'").get() as { value_json: string } | undefined
    if (!row) return this.defaultSettings()
    const saved = JSON.parse(row.value_json) as Partial<AppSettings>
    // The former opt-in setting no longer controls automatic vocal refinement.
    delete (saved as Partial<AppSettings> & { autoVocalSplit?: boolean }).autoVocalSplit
    const defaults = this.defaultSettings()
    return {
      ...defaults,
      ...saved,
      appearance: normalizeAppearance(saved.appearance),
      network: { ...defaults.network, ...saved.network },
      recordingAudio: { ...defaults.recordingAudio, ...saved.recordingAudio }
    }
  }

  saveSettings(settings: AppSettings): AppSettings {
    settings = { ...settings, appearance: normalizeAppearance(settings.appearance) }
    const now = new Date().toISOString()
    this.sqlite.prepare(`
      INSERT INTO settings(key, value_json, updated_at) VALUES ('app', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(JSON.stringify(settings), now)
    return settings
  }

  createSong(input: CreateSongInput, id = randomUUID()): string {
    this.sqlite.transaction(() => this.insertSong(input, id))()
    return id
  }

  createSongWithJob(
    input: CreateSongInput & { status: 'queued' | 'blockedRuntime'; phase: string },
    id: string,
    type: 'separate' | 'normalizeStems',
    payload: unknown
  ): string {
    return this.sqlite.transaction(() => {
      this.insertSong(input, id)
      return this.createJob(type, id, input.status, input.phase, payload)
    })()
  }

  private insertSong(input: CreateSongInput, id: string): void {
    const now = new Date().toISOString()
    this.sqlite.prepare(`
      INSERT INTO songs(
        id, title, artist, source_rel_path, source_hash, source_format, duration_ms, sample_rate,
        channels, artwork_rel_path, status, phase, created_at, updated_at, library_search_text
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, input.title, input.artist, input.sourceRelPath, input.sourceHash, input.sourceFormat,
      input.durationMs, input.sampleRate, input.channels, input.artworkRelPath, input.status,
      input.phase ?? null, now, now, `${input.title}\n${input.artist}`.toLowerCase()
    )
    // Initial mix defaults are not a practice session.
    this.writePractice(createDefaultPracticeState(id), false)
  }

  findBySourceHash(hash: string): SongSummary | null {
    const row = this.sqlite.prepare('SELECT * FROM songs WHERE source_hash = ? ORDER BY created_at, rowid LIMIT 1').get(hash) as SongRow | undefined
    return row ? this.songRowToSummary(row) : null
  }

  recoveryTargets(): Array<{ id: string; durationMs: number }> {
    return this.sqlite.prepare('SELECT id, duration_ms AS durationMs FROM songs').all() as Array<{ id: string; durationMs: number }>
  }

  listSongs(query = '', filter: 'all' | 'favorite' | 'processing' | 'recent' = 'all'): SongSummary[] {
    const { where, values, order } = this.libraryFilter(query, filter)
    const rows = this.sqlite.prepare(`SELECT ${SUMMARY_COLUMNS} FROM songs ${where} ORDER BY ${order}`).all(...values) as SongRow[]
    return this.summarizeSongs(rows)
  }

  listPlaybackSongs(songId?: string): PlaybackSong[] {
    return this.sqlite.prepare(`
      SELECT id, title, artist, status, duration_ms AS durationMs, phase,
        CASE WHEN artwork_rel_path <> '' THEN 'bandbuddy-media://song/' || id || '/artwork' END AS artworkUrl,
        updated_at AS updatedAt, last_practiced_at AS lastPracticedAt
      FROM songs ${songId ? 'WHERE id = ?' : `ORDER BY ${LIBRARY_ORDER}`}
    `).all(...(songId ? [songId] : [])) as PlaybackSong[]
  }

  listSongsPage(input: LibraryPageRequest = {}): LibraryPageResult {
    const limit = Number.isFinite(input.limit) ? Math.min(200, Math.max(1, Math.trunc(input.limit!))) : 80
    const offset = Number.isFinite(input.offset) ? Math.max(0, Math.trunc(input.offset!)) : 0
    const { where, values, order } = this.libraryFilter(input.query ?? '', input.filter ?? 'all')
    const { total } = this.sqlite.prepare(`SELECT COUNT(*) AS total FROM songs ${where}`).get(...values) as { total: number }
    if (offset >= total) return { items: [], total, offset, limit }
    const rows = this.sqlite.prepare(`SELECT ${SUMMARY_COLUMNS} FROM songs ${where} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...values, limit, offset) as SongRow[]
    const items = this.summarizeSongs(rows)
    return { items: input.filter === 'recent' ? this.resumeSummaries(items) : items, total, offset, limit }
  }

  recentSongs(limit = 3): SongSummary[] {
    const count = Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.trunc(limit))) : 3
    const rows = this.sqlite.prepare(`SELECT ${SUMMARY_COLUMNS} FROM songs WHERE last_practiced_at IS NOT NULL ORDER BY ${RECENT_ORDER} LIMIT ?`).all(count) as SongRow[]
    return this.resumeSummaries(this.summarizeSongs(rows))
  }

  private resumeSummaries(songs: SongSummary[]): SongSummary[] {
    if (!songs.length) return songs
    const rows = this.sqlite.prepare(`SELECT song_id, state_json FROM practice_states
      WHERE song_id IN (${songs.map(() => '?').join(',')}) AND json_extract(state_json, '$.selectedSegmentId') IS NOT NULL`)
      .all(...songs.map(song => song.id)) as Array<{ song_id: string; state_json: string }>
    const labels = new Map(rows.map(row => [row.song_id, resumeLabel(JSON.parse(row.state_json))]))
    return songs.map(song => labels.has(song.id) ? { ...song, resumeLabel: labels.get(song.id) } : song)
  }

  private refreshSongSearch(): void {
    // The partial index is empty between imports/renames. Plain SQLite
    // writers can invalidate keys without having to register JS functions.
    if (this.sqlite.prepare('SELECT 1 FROM songs WHERE library_search_text IS NULL LIMIT 1').get()) {
      this.sqlite.exec('UPDATE songs SET library_search_text = bb_lower(title || char(10) || artist) WHERE library_search_text IS NULL')
    }
  }

  private libraryFilter(query: string, filter: LibraryPageRequest['filter']) {
    const predicates: string[] = []
    const values: string[] = []
    const normalized = query.trim().toLocaleLowerCase()
    if (normalized) {
      // instr treats '%' and '_' literally. Cache locale-independent Unicode
      // lowercase only. Turkish, Azeri and Lithuanian have special casing.
      if (/^(tr|az|lt)(-|$)/i.test(Intl.DateTimeFormat().resolvedOptions().locale)) {
        predicates.push('instr(bb_casefold(title || char(10) || artist), ?) > 0')
      } else {
        this.refreshSongSearch()
        predicates.push('instr(library_search_text, ?) > 0')
      }
      values.push(normalized)
    }
    if (filter === 'favorite') predicates.push('favorite = 1')
    if (filter === 'processing') predicates.push("status IN ('blockedRuntime', 'queued', 'processing')")
    if (filter === 'recent') predicates.push('last_practiced_at IS NOT NULL')
    return { where: predicates.length ? `WHERE ${predicates.join(' AND ')}` : '', values, order: filter === 'recent' ? RECENT_ORDER : LIBRARY_ORDER }
  }

  private summarizeSongs(rows: SongRow[]): SongSummary[] {
    const stems = new Map<string, Array<{ type: StemType; name: string | null }>>()
    const latestJobs = new Map<string, JobStatus>()
    for (let start = 0; start < rows.length; start += 400) {
      const batch = rows.slice(start, start + 400)
      const separations = batch.map(row => row.active_separation_id).filter((id): id is string => Boolean(id))
      if (separations.length) {
        const records = this.sqlite.prepare(`SELECT separation_id, type, name FROM stems WHERE separation_id IN (${separations.map(() => '?').join(',')})`).all(...separations) as Array<{ separation_id: string; type: StemType; name: string | null }>
        for (const record of records) {
          const group = stems.get(record.separation_id) ?? []
          group.push(record)
          stems.set(record.separation_id, group)
        }
      }
      for (const type of ['guitarSplit', 'vocalSplit'] as const) {
        const required = type === 'guitarSplit' ? GUITAR_SPLIT_STEMS : VOCAL_SPLIT_STEMS
        const missing = batch.filter(row => {
          if (!row.active_separation_id) return false
          const available = stems.get(row.active_separation_id)
          return !required.every(stem => available?.some(item => item.type === stem))
        })
        if (!missing.length) continue
        const records = this.sqlite.prepare(`
          SELECT id, (SELECT status FROM jobs WHERE song_id = songs.id AND type = ?
            AND COALESCE(json_extract(payload_json, '$.baseSeparationId'), CASE WHEN type = 'guitarSplit' THEN songs.active_separation_id END) = songs.active_separation_id
            ORDER BY created_at DESC, rowid DESC LIMIT 1) AS status
          FROM songs WHERE id IN (${missing.map(() => '?').join(',')})
        `).all(type, ...missing.map(row => row.id)) as Array<{ id: string; status: JobStatus | null }>
        for (const record of records) if (record.status) latestJobs.set(`${record.id}:${type}`, record.status)
      }
    }
    return rows.map(row => this.songRowToSummary(row, stems.get(row.active_separation_id ?? '') ?? [], latestJobs.get(`${row.id}:guitarSplit`) ?? null, latestJobs.get(`${row.id}:vocalSplit`) ?? null))
  }

  getSong(id: string): SongDetail | null {
    const row = this.sqlite.prepare('SELECT * FROM songs WHERE id = ?').get(id) as SongRow | undefined
    if (!row) return null
    const stems = row.active_separation_id
      ? (this.sqlite.prepare('SELECT * FROM stems WHERE separation_id = ?').all(row.active_separation_id) as StemRow[]).map(this.stemRowToRecord)
      : []
    const recordingTakes = this.getRecordingTakes(id)
    const recordingTracks = this.getRecordingTracks(id)
    const practiceRow = this.sqlite.prepare('SELECT state_json FROM practice_states WHERE song_id = ?').get(id) as { state_json: string } | undefined
    const defaults = createDefaultPracticeState(id)
    const savedPractice = practiceRow ? JSON.parse(practiceRow.state_json) as Partial<PracticeState> : {}
    const guitarSplitEnabled = Boolean(savedPractice.guitarSplitEnabled && GUITAR_SPLIT_STEMS.every(type => stems.some(stem => stem.type === type)))
    const vocalSplitEnabled = Boolean(savedPractice.vocalSplitEnabled && VOCAL_SPLIT_STEMS.every(type => stems.some(stem => stem.type === type)))
    const practice: PracticeState = {
      ...defaults,
      ...savedPractice,
      eq: normalizeSongEq(savedPractice.eq),
      ...(row.bpm === null ? {} : { metronomeBpm: row.bpm }),
      metronomeOffsetMs: row.beat_offset_ms,
      guitarSplitEnabled,
      vocalSplitEnabled,
      selectedStem: row.source_format === 'existing-stems'
        ? savedPractice.selectedStem ?? stems[0]?.type ?? defaults.selectedStem
        : normalizeSelectedStemForVocalMode(normalizeSelectedStemForGuitarMode(savedPractice.selectedStem ?? defaults.selectedStem, guitarSplitEnabled), vocalSplitEnabled),
      tracks: normalizeTrackStates(savedPractice.tracks),
      trackOrder: normalizeTrackOrder(savedPractice.trackOrder, recordingTracks.map((track) => track.id))
    }
    if (practice.selectedStem && stems.length && !stems.some(stem => stem.type === practice.selectedStem)) {
      practice.selectedStem = stems.find(stem => stem.type === 'vocals')?.type ?? stems[0]!.type
      practice.listen = 'mix'
    }
    const grid = this.sqlite.prepare('SELECT grid_json FROM song_beats WHERE song_id=?').get(id) as { grid_json: string } | undefined
    return {
      ...this.songRowToSummary(row),
      ...(grid && { beatGrid: JSON.parse(grid.grid_json) }),
      bpm: row.bpm,
      beatOffsetMs: row.beat_offset_ms,
      musicalKey: row.musical_key,
      musicalKeySource: row.musical_key_source,
      keyAnalysis: parseKeyAnalysis(row.key_analysis_json),
      timeSignature: row.time_signature,
      sourceFormat: row.source_rel_path || row.source_format === 'existing-stems' ? row.source_format : null,
      videoUrl: row.video_rel_path ? `bandbuddy-media://song/${row.id}/video` : null,
      sampleRate: row.sample_rate,
      channels: row.channels,
      lyrics: row.lyrics_lrc ? parseLyrics(row.lyrics_lrc, row.lyrics_file_name ?? 'lyrics.lrc') : null,
      stems,
      practice,
      recordingTakes,
      recordingTracks
    }
  }

  getSongSummary(id: string): SongSummary | null {
    const row = this.sqlite.prepare(`SELECT ${SUMMARY_COLUMNS} FROM songs WHERE id = ?`).get(id) as SongRow | undefined
    return row ? this.songRowToSummary(row) : null
  }

  getSongRow(id: string): SongRow | null {
    return (this.sqlite.prepare('SELECT * FROM songs WHERE id = ?').get(id) as SongRow | undefined) ?? null
  }

  private songRowToSummary = (row: SongRow, suppliedStems?: Array<{ type: StemType; name: string | null }>, latestJob?: JobStatus | null, latestVocalJob?: JobStatus | null): SongSummary => {
    const stemRows = suppliedStems ?? (row.active_separation_id
      ? this.sqlite.prepare('SELECT type, name FROM stems WHERE separation_id = ?').all(row.active_separation_id) as Array<{ type: StemType; name: string | null }>
      : [])
    return {
      id: row.id,
      title: row.title,
      artist: row.artist,
      durationMs: row.duration_ms,
      artworkUrl: row.artwork_rel_path ? `bandbuddy-media://song/${row.id}/artwork` : null,
      favorite: Boolean(row.favorite),
      status: row.status,
      progress: row.progress,
      phase: row.phase,
      stemTypes: stemRows.map((stem) => stem.type),
      stemNames: Object.fromEntries(stemRows.filter((stem) => stem.name).map((stem) => [stem.type, stem.name!])),
      guitarSplitStatus: this.refinementStatus(row, 'guitarSplit', stemRows.map(stem => stem.type), latestJob),
      vocalSplitStatus: this.refinementStatus(row, 'vocalSplit', stemRows.map(stem => stem.type), latestVocalJob),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastPracticedAt: row.last_practiced_at
    }
  }

  private refinementStatus(song: SongRow, kind: 'guitarSplit' | 'vocalSplit', types: StemType[], supplied?: JobStatus | null): GuitarSplitStatus {
    const required = kind === 'guitarSplit' ? GUITAR_SPLIT_STEMS : VOCAL_SPLIT_STEMS
    if (required.every(type => types.includes(type))) return 'ready'
    if (!song.active_separation_id) return 'missing'
    const latest = supplied === undefined ? (this.sqlite.prepare(`
      SELECT status FROM jobs WHERE song_id = ? AND type = ?
        AND COALESCE(json_extract(payload_json, '$.baseSeparationId'), CASE WHEN type = 'guitarSplit' THEN ? END) = ?
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).get(song.id, kind, song.active_separation_id, song.active_separation_id) as { status: JobStatus } | undefined)?.status : supplied
    if (!latest || latest === 'completed') return 'missing'
    return ['failed', 'cancelled', 'interrupted'].includes(latest) ? 'failed' : 'pending'
  }

  saveBeatGrid(songId: string, grid: import('@shared/domain.js').BeatGrid): void {
    this.sqlite.transaction(() => {
      this.sqlite.prepare('INSERT OR REPLACE INTO song_beats(song_id, grid_json) VALUES (?, ?)').run(songId, JSON.stringify(grid))
      this.updateSong(songId, { bpm: grid.bpm, beatOffsetMs: grid.beatOffsetMs })
    })()
  }

  separationVersions(songId: string) {
    type Version = { id: string; createdAt: string; model: string; tracks: number; active: number; pending: number }
    return (this.sqlite.prepare(`
      SELECT r.id, r.created_at AS createdAt, r.model_revision AS model,
        s.active_separation_id = r.id AS active, count(t.id) AS tracks,
        EXISTS(SELECT 1 FROM jobs j WHERE j.song_id=r.song_id AND j.type IN ('guitarSplit','vocalSplit')
          AND j.status NOT IN ('completed','cancelled','failed','interrupted')
          AND json_extract(j.payload_json,'$.baseSeparationId')=r.id) AS pending
      FROM separation_runs r JOIN songs s ON s.id=r.song_id JOIN stems t ON t.separation_id=r.id
      WHERE r.song_id=? AND r.status='completed' GROUP BY r.id ORDER BY r.created_at DESC, r.rowid DESC
    `).all(songId) as Version[]).map(v => ({ ...v, active: !!v.active, pending: !!v.pending }))
  }

  selectVersion(songId: string, version: string): SongDetail {
    return this.sqlite.transaction(() => {
      const target = this.separationVersions(songId).find(item => item.id === version)
      if (!target || target.pending) throw new Error('分轨版本还未准备好')
      const files = this.versionFiles(songId, version)
      const root = this.getSettings().libraryRoot
      if (files.some(file => !existsSync(path.resolve(root, file.relPath)))) throw new Error('该版本缺少音频文件，已保留当前版本')
      this.sqlite.prepare("UPDATE songs SET active_separation_id=?, duration_ms=?, phase='分轨版本已切换', updated_at=? WHERE id=?")
        .run(version, Math.max(...files.map(file => file.durationMs)), new Date().toISOString(), songId)
      const song = this.getSong(songId)!
      this.writePractice(song.practice, false)
      return song
    })()
  }

  // Copy immutable media references, never duplicate the audio or replace an
  // existing stem in place. A candidate becomes selectable only after commit.
  forkVersion(songId: string, base: string, group: 'vocals' | 'guitar', model: string): string {
    if (this.getSongRow(songId)?.active_separation_id !== base) throw new Error('音轨已更新，请重新选择')
    const version = randomUUID()
    this.sqlite.prepare(`INSERT INTO separation_runs(id,song_id,model_name,model_revision,device,status,created_at)
      SELECT ?,song_id,model_name,?,device,'preparing',? FROM separation_runs WHERE id=? AND song_id=?`)
      .run(version, model, new Date().toISOString(), base, songId)
    const excluded: readonly StemType[] = group === 'vocals' ? VOCAL_SPLIT_STEMS : GUITAR_SPLIT_STEMS
    const copy = this.sqlite.prepare(`INSERT INTO stems(id,song_id,separation_id,type,name,rel_path,peaks_rel_path,duration_ms,sample_rate,channels,num_frames,encoding_gain,refinement_id)
      SELECT ?,song_id,?,type,name,rel_path,peaks_rel_path,duration_ms,sample_rate,channels,num_frames,encoding_gain,refinement_id FROM stems WHERE id=?`)
    for (const file of this.versionFiles(songId, base)) if (!excluded.includes(file.type)) copy.run(randomUUID(), version, file.id)
    return version
  }

  queueVocalSplit(songId: string, inputSha256: string, modelId: VocalModelId, storageFormat: StemStorageFormat, enableVocalSplitOnSuccess = false, version?: string): string | null {
    const song = this.getSong(songId)
    if (!song) throw new Error('SONG_NOT_FOUND')
    if (song.sourceFormat === 'existing-stems') throw new Error('VOCAL_SPLIT_IMPORTED_STEMS_UNSUPPORTED')
    const separationId = version ?? this.getSongRow(songId)?.active_separation_id
    if (!separationId) throw new Error('VOCAL_SOURCE_NOT_AVAILABLE')
    const file = this.versionFiles(songId, separationId).find(stem => stem.type === 'vocals')
    if (!file) throw new Error('VOCAL_SOURCE_NOT_AVAILABLE')
    if (!version && song.vocalSplitStatus === 'ready') return null
    const existing = this.sqlite.prepare("SELECT id, payload_json FROM jobs WHERE song_id = ? AND type = 'vocalSplit' AND status IN ('queued', 'blockedRuntime', 'preparing', 'separating', 'transcribing', 'postprocessing', 'cancelling') ORDER BY created_at DESC").all(songId) as Array<{ id: string; payload_json: string }>
    const matching = existing.find(row => { const payload = JSON.parse(row.payload_json) as VocalSplitJobPayload; return payload.inputStemId === file.id && payload.inputSha256 === inputSha256 })
    if (matching) {
      if (enableVocalSplitOnSuccess) this.updateJobPayload(matching.id, { ...JSON.parse(matching.payload_json), enableVocalSplitOnSuccess: true })
      return matching.id
    }
    const payload: VocalSplitJobPayload = { sourceRelPath: file.relPath, baseSeparationId: separationId, candidate: !!version, inputStemId: file.id, inputSha256, modelId, storageFormat, enableVocalSplitOnSuccess }
    return this.createJob('vocalSplit', songId, 'queued', '等待细分主唱与和声', payload)
  }

  assertVocalSplitInput(songId: string, payload: VocalSplitJobPayload): void {
    const song = this.getSongRow(songId)
    const input = this.sqlite.prepare("SELECT id FROM stems WHERE song_id = ? AND separation_id = ? AND type = 'vocals'").get(songId, payload.baseSeparationId) as { id: string } | undefined
    if (!song || (!payload.candidate && song.active_separation_id !== payload.baseSeparationId) || input?.id !== payload.inputStemId) throw new Error('STALE_VOCAL_SPLIT')
  }

  completeVocalSplit(songId: string, jobId: string, payload: VocalSplitJobPayload, stems: StoredStemInput[], manifest: Record<string, unknown>): VocalSplitCompleted {
    if (stems.length !== 2 || !VOCAL_SPLIT_STEMS.every(type => stems.some(stem => stem.type === type))) throw new Error('INCOMPLETE_VOCAL_STEMS')
    const task = this.getJob(jobId)
    if (!task || task.songId !== songId || task.type !== 'vocalSplit' || ['cancelled', 'cancelling', 'failed', 'interrupted', 'completed'].includes(task.status)) throw new Error('VOCAL_TASK_NOT_ACTIVE')
    // A manual request may opt into an already running background task.
    const enableVocalSplitOnSuccess = (task.payload as VocalSplitJobPayload).enableVocalSplitOnSuccess === true
    this.assertVocalSplitInput(songId, payload)
    const now = new Date().toISOString(), refinementId = randomUUID()
    this.sqlite.transaction(() => {
      this.assertVocalSplitInput(songId, payload)
      const song = this.getSong(songId)!
      const first = song.vocalSplitStatus !== 'ready'
      this.sqlite.prepare(`INSERT INTO stem_refinements(id, song_id, base_separation_id, stem_group, input_stem_id, input_sha256, model_id, manifest_json, created_at) VALUES (?, ?, ?, 'vocals', ?, ?, ?, ?, ?)`).run(refinementId, songId, payload.baseSeparationId, payload.inputStemId, payload.inputSha256, payload.modelId, JSON.stringify({ ...manifest, stems }), now)
      const insert = this.sqlite.prepare(`INSERT INTO stems(id, song_id, separation_id, type, rel_path, peaks_rel_path, duration_ms, sample_rate, channels, num_frames, encoding_gain, refinement_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(separation_id, type) DO UPDATE SET id=excluded.id, rel_path=excluded.rel_path, peaks_rel_path=excluded.peaks_rel_path, duration_ms=excluded.duration_ms, sample_rate=excluded.sample_rate, channels=excluded.channels, num_frames=excluded.num_frames, encoding_gain=excluded.encoding_gain, refinement_id=excluded.refinement_id`)
      for (const stem of stems) insert.run(stem.id ?? randomUUID(), songId, payload.baseSeparationId, stem.type, stem.relPath, stem.peaksRelPath, stem.durationMs, stem.sampleRate, stem.channels, stem.numFrames ?? null, stem.encodingGain ?? 1, refinementId)
      if (payload.candidate) {
        this.sqlite.prepare("UPDATE separation_runs SET status='completed', completed_at=? WHERE id=?").run(now, payload.baseSeparationId)
      } else if (first || enableVocalSplitOnSuccess) {
        const parent = song.practice.tracks.find(track => track.stemType === 'vocals')!
        this.writePractice({
          ...song.practice,
          vocalSplitEnabled: enableVocalSplitOnSuccess || song.practice.vocalSplitEnabled,
          selectedStem: enableVocalSplitOnSuccess ? normalizeSelectedStemForVocalMode(song.practice.selectedStem, true) : song.practice.selectedStem,
          tracks: first ? song.practice.tracks.map(track => (VOCAL_SPLIT_STEMS as readonly StemType[]).includes(track.stemType) ? { ...parent, stemType: track.stemType } : track) : song.practice.tracks
        }, false)
      }
      this.sqlite.prepare("UPDATE jobs SET status='completed', phase='主唱与和声细分完成', progress=1, finished_at=? WHERE id=?").run(now, jobId)
      if (!payload.candidate) this.finishRefinement(songId, now)
    })()
    return { songId, baseSeparationId: payload.baseSeparationId, refinementId, enableVocalSplitOnSuccess }
  }

  private finishRefinement(songId: string, now: string): void {
    const song = this.getSongSummary(songId)
    if (!song) return
    const states = [song.guitarSplitStatus, song.vocalSplitStatus]
    const phase = states.includes('pending') ? '基础分轨可练习，细分处理中'
      : states.includes('failed') ? '细分未完成，基础分轨可继续' : '分离完成'
    this.sqlite.prepare("UPDATE songs SET status='ready', progress=1, phase=?, updated_at=? WHERE id=?").run(phase, now, songId)
  }

  private stemRowToRecord = (row: StemRow): StemRecord => ({
    id: row.id,
    songId: row.song_id,
    separationId: row.separation_id,
    numFrames: row.num_frames ?? undefined,
    encodingGain: row.encoding_gain ?? 1,
    refinementId: row.refinement_id,
    name: row.name,
    type: row.type,
    durationMs: row.duration_ms,
    sampleRate: row.sample_rate,
    channels: row.channels,
    mediaUrl: `bandbuddy-media://song/${row.song_id}/stem/${row.id}`,
    peaksUrl: row.peaks_rel_path ? `bandbuddy-media://song/${row.song_id}/peaks/${row.id}` : null
  })

  updateSong(id: string, patch: {
    title?: string
    artist?: string
    favorite?: boolean
    bpm?: number | null
    beatOffsetMs?: number
    musicalKey?: string | null
    musicalKeySource?: MusicalKeySource | null
    timeSignature?: string | null
  }): SongDetail {
    const mapping: Record<string, string> = {
      title: 'title', artist: 'artist', favorite: 'favorite', bpm: 'bpm', beatOffsetMs: 'beat_offset_ms', musicalKey: 'musical_key', musicalKeySource: 'musical_key_source', timeSignature: 'time_signature'
    }
    const normalizedPatch = { ...patch }
    if (Object.hasOwn(patch, 'musicalKey') && !Object.hasOwn(patch, 'musicalKeySource')) {
      normalizedPatch.musicalKeySource = patch.musicalKey ? 'manual' : null
    }
    const updates: string[] = []
    const values: unknown[] = []
    for (const [key, value] of Object.entries(normalizedPatch)) {
      if (!(key in mapping)) continue
      updates.push(`${mapping[key]} = ?`)
      values.push(typeof value === 'boolean' ? Number(value) : value)
    }
    if (updates.length) {
      updates.push('updated_at = ?')
      values.push(new Date().toISOString(), id)
      this.sqlite.prepare(`UPDATE songs SET ${updates.join(', ')} WHERE id = ?`).run(...values)
    }
    const song = this.getSong(id)
    if (!song) throw new Error('SONG_NOT_FOUND')
    return song
  }

  saveKeyAnalysis(id: string, analysis: MusicalKeyAnalysis): SongDetail {
    const row = this.sqlite.prepare('SELECT musical_key, musical_key_source FROM songs WHERE id = ?').get(id) as Pick<SongRow, 'musical_key' | 'musical_key_source'> | undefined
    if (!row) throw new Error('SONG_NOT_FOUND')
    const preserveManual = row.musical_key_source === 'manual' && Boolean(row.musical_key)
    this.sqlite.prepare(`
      UPDATE songs
      SET key_analysis_json = ?, musical_key = ?, musical_key_source = ?, updated_at = ?
      WHERE id = ?
    `).run(
      JSON.stringify(analysis),
      preserveManual ? row.musical_key : analysis.label,
      preserveManual ? 'manual' : 'detected',
      new Date().toISOString(),
      id
    )
    const song = this.getSong(id)
    if (!song) throw new Error('SONG_NOT_FOUND')
    return song
  }

  setLyrics(id: string, fileName: string, lrc: string): SongDetail {
    const result = this.sqlite.prepare(
      'UPDATE songs SET lyrics_lrc = ?, lyrics_file_name = ?, updated_at = ? WHERE id = ?'
    ).run(lrc, fileName, new Date().toISOString(), id)
    if (result.changes === 0) throw new Error('SONG_NOT_FOUND')
    const song = this.getSong(id)
    if (!song) throw new Error('SONG_NOT_FOUND')
    return song
  }

  savePractice(state: PracticeState): void {
    this.sqlite.transaction(() => this.writePractice(state, true))()
  }

  private writePractice(state: PracticeState, touch: boolean): void {
    const now = new Date().toISOString()
    const normalized = { ...state, eq: normalizeSongEq(state.eq), updatedAt: now }
    this.sqlite.prepare(`
      INSERT INTO practice_states(song_id, state_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(song_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at
    `).run(state.songId, JSON.stringify(normalized), now)
    const upsert = this.sqlite.prepare(`
      INSERT INTO track_states(song_id, stem_type, gain_db, muted, solo) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(song_id, stem_type) DO UPDATE SET gain_db = excluded.gain_db, muted = excluded.muted, solo = excluded.solo
      WHERE gain_db != excluded.gain_db OR muted != excluded.muted OR solo != excluded.solo
    `)
    for (const track of state.tracks) upsert.run(state.songId, track.stemType, track.gainDb, Number(track.muted), Number(track.solo))
    if (touch) this.sqlite.prepare('UPDATE songs SET beat_offset_ms = ?, last_practiced_at = ?, updated_at = ? WHERE id = ?')
      .run(state.metronomeOffsetMs, now, now, state.songId)
  }

  createJob(type: JobRecord['type'], songId: string | null, status: JobStatus, phase: string, payload: unknown): string {
    const id = randomUUID()
    this.sqlite.prepare(`
      INSERT INTO jobs(id, song_id, type, status, phase, progress, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, 0, ?, ?)
    `).run(id, songId, type, status, phase, JSON.stringify(payload), new Date().toISOString())
    return id
  }

  // Keep song names local to the task panel and payloads out of renderer events.
  listTaskSummaries(jobId?: string, activeOnly = false, limit?: number): JobRecord[] {
    const select = `
      SELECT j.id, j.song_id, j.score_project_id, j.type, j.status, j.phase, j.progress,
             j.error_code, j.error_message, j.created_at, j.started_at, j.finished_at, s.title AS song_title
      FROM jobs j LEFT JOIN songs s ON s.id = j.song_id
      WHERE j.type != 'transcribe'
    `
    const read = (clause: string, ...params: (string | number)[]): JobRecord[] => {
      const rows = this.sqlite.prepare(`${select} ${clause}`).all(...params) as Array<JobRow & { song_title: string | null }>
      return rows.map(row => ({ ...this.jobRowToRecord(row), ...(row.song_title ? { songTitle: row.song_title } : {}) }))
    }
    if (jobId) return read('AND j.id = ?', jobId)
    const order = 'ORDER BY j.created_at DESC, j.rowid DESC'
    if (!activeOnly && limit === undefined) return read(order)
    const active = read(`AND j.${ACTIVE_JOB_CONDITION} ${order}`, ...RUNNING_JOB_STATUSES)
    if (activeOnly || !limit) return active
    const history = read(`AND NOT (j.${ACTIVE_JOB_CONDITION}) ${order} LIMIT ?`, ...RUNNING_JOB_STATUSES, limit)
    return [...active, ...history]
  }

  activeSongJobIds(songId: string): string[] {
    const rows = this.sqlite.prepare(`SELECT id FROM jobs WHERE song_id = ? AND type != 'transcribe' AND ${ACTIVE_JOB_CONDITION}`)
      .all(songId, ...RUNNING_JOB_STATUSES) as { id: string }[]
    return rows.map(row => row.id)
  }

  hasBlockedSeparationJobs(): boolean {
    return Boolean(this.sqlite.prepare("SELECT 1 FROM jobs WHERE status = 'blockedRuntime' AND type != 'transcribe' LIMIT 1").get())
  }

  listJobs(): JobRecord[] {
    const rows = this.sqlite.prepare('SELECT * FROM jobs ORDER BY created_at DESC').all() as JobRow[]
    return rows.map(this.jobRowToRecord)
  }

  activeSeparationJob(songId: string, type: 'separate' | 'guitarSplit' | 'vocalSplit'): string | null {
    const row = this.sqlite.prepare(`
      SELECT j.id FROM jobs j JOIN songs s ON s.id = j.song_id
      WHERE j.song_id = ? AND j.type = ?
        AND j.status IN ('queued', 'blockedRuntime', 'preparing', 'separating', 'postprocessing')
        AND (j.type = 'separate' OR json_extract(j.payload_json, '$.baseSeparationId') = s.active_separation_id)
      ORDER BY j.created_at DESC, j.rowid DESC LIMIT 1
    `).get(songId, type) as { id: string } | undefined
    return row?.id ?? null
  }

  getJob(id: string): (JobRecord & { payload: unknown }) | null {
    const row = this.sqlite.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined
    return row ? { ...this.jobRowToRecord(row), payload: JSON.parse(row.payload_json) as unknown } : null
  }

  updateJobPayload(id: string, payload: unknown): void {
    this.sqlite.prepare('UPDATE jobs SET payload_json = ? WHERE id = ?').run(JSON.stringify(payload), id)
  }

  pendingExportPaths(): string[] {
    return (this.sqlite.prepare(`SELECT p.value AS file FROM jobs j, json_each(j.payload_json, '$.outputPaths') p
      WHERE j.type='export' AND j.status IN ('queued','preparing','postprocessing','cancelling','interrupted')`).all() as { file: string }[]).map(item => item.file)
  }

  nextQueuedJob(liveAudio = false): (JobRecord & { payload: unknown }) | null {
    // Keep queued score projects dormant while the score service is unavailable.
    const row = this.sqlite.prepare(`
      SELECT * FROM jobs WHERE status = 'queued' AND type != 'transcribe'
        AND (? = 0 OR type NOT IN ('separate', 'guitarSplit', 'vocalSplit'))
      ORDER BY created_at, rowid LIMIT 1
    `).get(liveAudio ? 1 : 0) as JobRow | undefined
    return row ? { ...this.jobRowToRecord(row), payload: JSON.parse(row.payload_json) as unknown } : null
  }

  setJobState(id: string, status: JobStatus, phase: string, progress: number, errorCode: string | null = null, errorMessage: string | null = null): void {
    const now = new Date().toISOString()
    const started = ['preparing', 'separating', 'transcribing', 'postprocessing'].includes(status) ? now : null
    const finished = finishedStatuses.includes(status) ? now : null
    this.sqlite.prepare(`
      UPDATE jobs SET status = ?, phase = ?, progress = ?, error_code = ?, error_message = ?,
        started_at = COALESCE(started_at, ?), finished_at = COALESCE(?, finished_at) WHERE id = ?
    `).run(status, phase, progress, errorCode, errorMessage, started, finished, id)
    const row = this.sqlite.prepare(`
      SELECT jobs.song_id, jobs.type, songs.active_separation_id
      FROM jobs LEFT JOIN songs ON songs.id = jobs.song_id WHERE jobs.id = ?
        AND (jobs.type NOT IN ('guitarSplit', 'vocalSplit') OR
          COALESCE(json_extract(jobs.payload_json, '$.baseSeparationId'), songs.active_separation_id) = songs.active_separation_id)
    `).get(id) as { song_id: string | null; type: JobRecord['type']; active_separation_id: string | null } | undefined
    if (row?.song_id && ['guitarSplit', 'vocalSplit'].includes(row.type) && row.active_separation_id && errorCode !== 'STALE_REFINEMENT') {
      if (finished) this.finishRefinement(row.song_id, now)
      else this.sqlite.prepare("UPDATE songs SET status = 'ready', progress = 1, phase = '基础分轨可练习，细分处理中', updated_at = ? WHERE id = ?")
        .run(now, row.song_id)
    }
    if (row?.song_id && row.type !== 'export' && row.type !== 'transcribe' && !['guitarSplit', 'vocalSplit'].includes(row.type)) {
      const preservedPreviousSeparation = Boolean(row.active_separation_id)
      const songStatus: SongStatus = preservedPreviousSeparation ? 'ready'
        : status === 'blockedRuntime' ? 'blockedRuntime'
          : status === 'queued' ? 'queued'
            : RUNNING_JOB_STATUSES.includes(status) ? 'processing'
              : status === 'completed' ? 'ready' : 'failed'
      const songProgress = preservedPreviousSeparation ? 1 : progress
      const songPhase = preservedPreviousSeparation ? '已保留原分轨' : phase
      this.sqlite.prepare('UPDATE songs SET status = ?, progress = ?, phase = ?, updated_at = ? WHERE id = ?')
        .run(songStatus, songProgress, songPhase, now, row.song_id)
    }
  }

  unblockBaseJobs(): number {
    const jobs = this.sqlite.prepare(`SELECT id FROM jobs WHERE type='separate' AND status='blockedRuntime'
      AND COALESCE(json_extract(payload_json, '$.separationMode'), 'auto') IN ('auto', 'onnx')`).all() as { id: string }[]
    this.sqlite.transaction(() => {
      for (const job of jobs) this.setJobState(job.id, 'queued', '等待基础分轨', 0)
    })()
    return jobs.length
  }

  unblockRuntimeJobs(): number {
    const result = this.sqlite.prepare("UPDATE jobs SET status = 'queued', phase = '等待分离' WHERE status = 'blockedRuntime' AND type != 'transcribe'").run()
    this.sqlite.prepare("UPDATE songs SET status = 'queued', phase = '等待分离' WHERE status = 'blockedRuntime' AND active_separation_id IS NULL").run()
    return result.changes
  }

  retryJob(id: string): void {
    const now = new Date().toISOString()
    const retried = this.sqlite.prepare(`
      UPDATE jobs SET status = 'queued', phase = '等待重试', progress = 0, error_code = NULL,
        error_message = NULL, started_at = NULL, finished_at = NULL, created_at = ?
      WHERE id = ? AND status IN ('failed', 'cancelled', 'interrupted')
    `).run(now, id)
    if (!retried.changes) return
    const row = this.sqlite.prepare(`
      SELECT jobs.song_id, jobs.type, songs.active_separation_id
      FROM jobs LEFT JOIN songs ON songs.id = jobs.song_id WHERE jobs.id = ?
        AND (jobs.type NOT IN ('guitarSplit', 'vocalSplit') OR
          COALESCE(json_extract(jobs.payload_json, '$.baseSeparationId'), songs.active_separation_id) = songs.active_separation_id)
    `).get(id) as { song_id: string | null; type: JobRecord['type']; active_separation_id: string | null } | undefined
    if (row?.song_id && row.type !== 'export' && row.type !== 'transcribe' && !['guitarSplit', 'vocalSplit'].includes(row.type) && !row.active_separation_id) {
      this.sqlite.prepare("UPDATE songs SET status = 'queued', phase = '等待重试', progress = 0 WHERE id = ?").run(row.song_id)
    } else if (row?.song_id && ['guitarSplit', 'vocalSplit'].includes(row.type) && row.active_separation_id) {
      this.sqlite.prepare("UPDATE songs SET status = 'ready', phase = '基础分轨可练习，细分处理中', progress = 1 WHERE id = ?").run(row.song_id)
    }
  }

  clearFinishedJobs(): void {
    this.sqlite.prepare("DELETE FROM jobs WHERE type != 'transcribe' AND status IN ('completed', 'cancelled')").run()
  }

  activateSeparation(
    songId: string,
    jobId: string,
    modelRevision: string,
    device: string,
    stems: StoredStemInput[],
    enableGuitarSplitOnSuccess = false
  ): string {
    const separationId = randomUUID()
    const now = new Date().toISOString()
    const currentPractice = enableGuitarSplitOnSuccess ? this.getSong(songId)?.practice ?? null : null
    const activatedPractice = currentPractice ? {
      ...currentPractice,
      guitarSplitEnabled: true,
      selectedStem: normalizeSelectedStemForGuitarMode(currentPractice.selectedStem, true),
      updatedAt: now
    } : null
    this.sqlite.transaction(() => {
      this.sqlite.prepare(`
        INSERT INTO separation_runs(id, song_id, model_name, model_revision, device, status, created_at, completed_at)
        VALUES (?, ?, 'bandbuddy-stems', ?, ?, 'completed', ?, ?)
      `).run(separationId, songId, modelRevision, device, now, now)
      const insert = this.sqlite.prepare(`
        INSERT INTO stems(id, song_id, separation_id, type, rel_path, peaks_rel_path, duration_ms, sample_rate, channels, name)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const stem of stems) {
        insert.run(stem.id ?? randomUUID(), songId, separationId, stem.type, stem.relPath, stem.peaksRelPath, stem.durationMs, stem.sampleRate, stem.channels, stem.name ?? null)
      }
      this.sqlite.prepare(`
        UPDATE songs SET active_separation_id = ?, status = 'ready', progress = 1,
          phase = '分离完成', duration_ms = ?, sample_rate = 44100, channels = 2, updated_at = ? WHERE id = ?
      `).run(separationId, Math.max(...stems.map((stem) => stem.durationMs)), now, songId)
      this.sqlite.prepare(`
        UPDATE jobs SET status = 'completed', phase = '分离完成', progress = 1, finished_at = ? WHERE id = ?
      `).run(now, jobId)
      if (activatedPractice) {
        this.sqlite.prepare(`
          INSERT INTO practice_states(song_id, state_json, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(song_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at
        `).run(songId, JSON.stringify(activatedPractice), now)
      }
    })()
    return separationId
  }

  publishBaseSeparationAndQueueGuitar(
    songId: string,
    baseJobId: string,
    modelRevision: string,
    device: string,
    stems: StoredStemInput[],
    guitar: Omit<GuitarSplitJobPayload, 'baseSeparationId' | 'expectedActiveSeparationId'>
  ): { separationId: string; guitarJobId: string; activated: boolean } {
    const guitarJobId = randomUUID()
    const published = this.publishBaseVersion(songId, baseJobId, modelRevision, device, stems, 'six', { ...guitar, guitarJobId })
    return { ...published, guitarJobId }
  }

  publishBaseVersion(
    songId: string,
    baseJobId: string,
    modelRevision: string,
    device: string,
    stems: StoredStemInput[],
    layout: 'four' | 'six',
    refinement?: Omit<GuitarSplitJobPayload, 'baseSeparationId' | 'expectedActiveSeparationId'> & { guitarJobId: string }
  ): { separationId: string; activated: boolean } {
    const song = this.getSongRow(songId)
    if (!song) throw new Error('SONG_NOT_FOUND')
    const stemTypes = new Set(stems.map((stem) => stem.type))
    const expected = layout === 'four' ? FOUR_STEM_ORDER : LEGACY_STEM_ORDER
    if ((layout === 'four' && refinement) || !expected.every(stem => stemTypes.has(stem)) || stems.length !== expected.length) {
      throw new Error('INCOMPLETE_BASE_STEMS')
    }
    const separationId = randomUUID()
    const activated = !song.active_separation_id
    const phase = layout === 'four' ? '高质量四轨完成' : '基础分轨完成'
    const now = new Date().toISOString()
    const durationMs = Math.max(...stems.map((stem) => stem.durationMs))
    this.sqlite.transaction(() => {
      this.sqlite.prepare(`
        INSERT INTO separation_runs(id, song_id, model_name, model_revision, device, status, created_at, completed_at)
        VALUES (?, ?, 'bandbuddy-stems', ?, ?, 'completed', ?, ?)
      `).run(separationId, songId, modelRevision, device, now, now)
      const insert = this.sqlite.prepare(`
        INSERT INTO stems(id, song_id, separation_id, type, rel_path, peaks_rel_path, duration_ms, sample_rate, channels, num_frames, encoding_gain)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const stem of stems) {
        insert.run(stem.id ?? randomUUID(), songId, separationId, stem.type, stem.relPath, stem.peaksRelPath, stem.durationMs, stem.sampleRate, stem.channels, stem.numFrames ?? null, stem.encodingGain ?? 1)
      }
      if (activated) {
        this.sqlite.prepare(`
          UPDATE songs SET active_separation_id = ?, status = 'ready', progress = 1,
            phase = ?, duration_ms = ?, sample_rate = 44100,
            channels = 2, updated_at = ? WHERE id = ?
        `).run(separationId, refinement ? '基础分轨完成，吉他细分中' : phase, durationMs, now, songId)
      } else {
        this.sqlite.prepare(`
          UPDATE songs SET status = 'ready', progress = 1,
            phase = '新版本已生成，原分轨可继续使用', updated_at = ? WHERE id = ?
        `).run(now, songId)
      }
      const previousPractice = this.getSong(songId)?.practice
      if (activated && previousPractice) this.writePractice({ ...previousPractice, guitarSplitEnabled: false, vocalSplitEnabled: false }, false)
      this.sqlite.prepare(`
        UPDATE jobs SET status = 'completed', phase = ?, progress = 1, finished_at = ? WHERE id = ?
      `).run(phase, now, baseJobId)
      if (refinement) {
        const { guitarJobId, ...guitar } = refinement
        const payload: GuitarSplitJobPayload = {
          ...guitar,
          enableGuitarSplitOnSuccess: (this.getJob(baseJobId)?.payload as GuitarSplitJobPayload | undefined)?.enableGuitarSplitOnSuccess ?? guitar.enableGuitarSplitOnSuccess,
          candidate: !activated,
          baseSeparationId: separationId,
          expectedActiveSeparationId: separationId
        }
        this.sqlite.prepare(`
          INSERT INTO jobs(id, song_id, type, status, phase, progress, payload_json, created_at)
          VALUES (?, ?, 'guitarSplit', 'queued', '等待吉他细分', 0, ?, ?)
        `).run(guitarJobId, songId, JSON.stringify(payload), now)
      }
    })()
    return { separationId, activated }
  }

  completeGuitarSplit(
    songId: string,
    guitarJobId: string,
    payload: Pick<GuitarSplitJobPayload, 'baseSeparationId' | 'expectedActiveSeparationId' | 'enableGuitarSplitOnSuccess' | 'candidate'>,
    modelRevision: string,
    device: string,
    stems: StoredStemInput[]
  ): void {
    const job = this.getJob(guitarJobId)
    if (!job || job.songId !== songId || job.type !== 'guitarSplit' || ['cancelled', 'cancelling', 'failed', 'completed', 'interrupted'].includes(job.status)) throw new Error('GUITAR_TASK_NOT_ACTIVE')
    if ((job.payload as GuitarSplitJobPayload).baseSeparationId !== payload.baseSeparationId) throw new Error('STALE_GUITAR_SPLIT')
    const splitTypes = new Set(stems.map((stem) => stem.type))
    if (!GUITAR_SPLIT_STEMS.every((stem) => splitTypes.has(stem)) || stems.length !== GUITAR_SPLIT_STEMS.length) {
      throw new Error('INCOMPLETE_GUITAR_STEMS')
    }
    const separation = this.sqlite.prepare(`
      SELECT song_id FROM separation_runs WHERE id = ?
    `).get(payload.baseSeparationId) as { song_id: string } | undefined
    if (!separation || separation.song_id !== songId) throw new Error('BASE_SEPARATION_NOT_FOUND')
    const song = this.getSongRow(songId)
    if (!song || (!payload.candidate && song.active_separation_id !== payload.expectedActiveSeparationId)) {
      throw new Error('STALE_GUITAR_SPLIT')
    }
    const now = new Date().toISOString()
    const enable = (job.payload as GuitarSplitJobPayload).enableGuitarSplitOnSuccess ?? payload.enableGuitarSplitOnSuccess
    const currentPractice = enable && !payload.candidate ? this.getSong(songId)?.practice ?? null : null
    const activatedPractice = currentPractice ? {
      ...currentPractice,
      guitarSplitEnabled: true,
      selectedStem: normalizeSelectedStemForGuitarMode(currentPractice.selectedStem, true),
      updatedAt: now
    } : null
    this.sqlite.transaction(() => {
      const insert = this.sqlite.prepare(`
        INSERT INTO stems(id, song_id, separation_id, type, rel_path, peaks_rel_path, duration_ms, sample_rate, channels, num_frames, encoding_gain)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(separation_id, type) DO UPDATE SET
          id = excluded.id, rel_path = excluded.rel_path, peaks_rel_path = excluded.peaks_rel_path,
          duration_ms = excluded.duration_ms, sample_rate = excluded.sample_rate, channels = excluded.channels,
          num_frames = excluded.num_frames, encoding_gain = excluded.encoding_gain
      `)
      for (const stem of stems) {
        insert.run(stem.id ?? randomUUID(), songId, payload.baseSeparationId, stem.type, stem.relPath, stem.peaksRelPath, stem.durationMs, stem.sampleRate, stem.channels, stem.numFrames ?? null, stem.encodingGain ?? 1)
      }
      const duration = this.sqlite.prepare(`
        SELECT MAX(duration_ms) AS duration_ms FROM stems WHERE separation_id = ?
      `).get(payload.baseSeparationId) as { duration_ms: number }
      this.sqlite.prepare(`
        UPDATE separation_runs SET status = 'completed', completed_at = ? WHERE id = ?
      `).run(now, payload.baseSeparationId)
      this.sqlite.prepare(`INSERT INTO stem_refinements(id, song_id, base_separation_id, stem_group, input_stem_id, input_sha256, model_id, manifest_json, created_at) VALUES (?, ?, ?, 'guitar', '', '', ?, ?, ?)`).run(randomUUID(), songId, payload.baseSeparationId, modelRevision, JSON.stringify({ device, stems }), now)
      if (!payload.candidate) this.sqlite.prepare(`
        UPDATE songs SET active_separation_id = ?, duration_ms = ?, sample_rate = 44100, channels = 2 WHERE id = ?
      `).run(payload.baseSeparationId, duration.duration_ms, songId)
      this.sqlite.prepare(`
        UPDATE jobs SET status = 'completed', phase = '吉他细分完成', progress = 1, finished_at = ? WHERE id = ?
      `).run(now, guitarJobId)
      if (!payload.candidate) {
        this.finishRefinement(songId, now)
        if (activatedPractice) this.writePractice(activatedPractice, false)
      }
    })()
  }

  getStemAsset(songId: string, stemId: string): { relPath: string; peaksRelPath: string | null } | null {
    const row = this.sqlite.prepare('SELECT rel_path, peaks_rel_path FROM stems WHERE id = ? AND song_id = ?').get(stemId, songId) as { rel_path: string; peaks_rel_path: string | null } | undefined
    return row ? { relPath: row.rel_path, peaksRelPath: row.peaks_rel_path } : null
  }

  getActiveStemFiles(songId: string): Array<{ id: string; type: StemType; relPath: string; durationMs: number; encodingGain: number; numFrames?: number }> {
    const song = this.sqlite.prepare('SELECT active_separation_id FROM songs WHERE id = ?').get(songId) as { active_separation_id: string | null } | undefined
    if (!song?.active_separation_id) return []
    return this.versionFiles(songId, song.active_separation_id)
  }

  versionFiles(songId: string, version: string) {
    const rows = this.sqlite.prepare('SELECT id, type, rel_path, duration_ms, encoding_gain, num_frames FROM stems WHERE song_id = ? AND separation_id = ?').all(songId, version) as Array<{ id: string; type: StemType; rel_path: string; duration_ms: number; encoding_gain: number; num_frames: number | null }>
    return rows.map((row) => ({ id: row.id, type: row.type, relPath: row.rel_path, durationMs: row.duration_ms, encodingGain: row.encoding_gain, numFrames: row.num_frames ?? undefined }))
  }

  getRecordingTakes(songId: string): RecordingTake[] {
    const rows = this.sqlite.prepare('SELECT * FROM recording_takes WHERE song_id = ? ORDER BY created_at DESC').all(songId) as RecordingTakeRow[]
    return rows.map(this.recordingTakeRowToRecord)
  }

  getRecordingTake(id: string): RecordingTake | null {
    const row = this.sqlite.prepare('SELECT * FROM recording_takes WHERE id = ?').get(id) as RecordingTakeRow | undefined
    return row ? this.recordingTakeRowToRecord(row) : null
  }

  getRecordingTakeFile(id: string): { songId: string; sourceRelPath: string; previewRelPath: string; peaksRelPath: string | null } | null {
    const row = this.sqlite.prepare('SELECT song_id, source_rel_path, preview_rel_path, peaks_rel_path FROM recording_takes WHERE id = ?').get(id) as {
      song_id: string; source_rel_path: string; preview_rel_path: string; peaks_rel_path: string | null
    } | undefined
    return row ? { songId: row.song_id, sourceRelPath: row.source_rel_path, previewRelPath: row.preview_rel_path, peaksRelPath: row.peaks_rel_path } : null
  }

  getRecordingTracks(songId: string): RecordingTrackState[] {
    const rows = this.sqlite.prepare('SELECT * FROM recording_tracks WHERE song_id = ? ORDER BY sort_order, created_at').all(songId) as RecordingTrackRow[]
    return rows.map(this.recordingTrackRowToRecord)
  }

  getRecordingTrack(id: string): RecordingTrackState | null {
    const row = this.sqlite.prepare('SELECT * FROM recording_tracks WHERE id = ?').get(id) as RecordingTrackRow | undefined
    return row ? this.recordingTrackRowToRecord(row) : null
  }

  createRecordingTrack(songId: string): RecordingTrackState {
    const song = this.sqlite.prepare('SELECT id FROM songs WHERE id = ?').get(songId) as { id: string } | undefined
    if (!song) throw new Error('SONG_NOT_FOUND')
    const rows = this.sqlite.prepare('SELECT name, sort_order FROM recording_tracks WHERE song_id = ? ORDER BY sort_order').all(songId) as Array<{ name: string; sort_order: number }>
    const names = new Set(rows.map((row) => row.name))
    let index = 1
    while (names.has(`录音轨 ${index}`)) index += 1
    const id = randomUUID()
    const now = new Date().toISOString()
    const sortOrder = rows.reduce((maximum, row) => Math.max(maximum, row.sort_order), -1) + 1
    this.sqlite.prepare(`
      INSERT INTO recording_tracks(id, song_id, name, active_take_id, gain_db, muted, solo, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, NULL, 0, 0, 0, ?, ?, ?)
    `).run(id, songId, `录音轨 ${index}`, sortOrder, now, now)
    const track = this.getRecordingTrack(id)
    if (!track) throw new Error('RECORDING_TRACK_CREATE_FAILED')
    return track
  }

  createRecordingTake(input: StoredRecordingTakeInput): RecordingTake {
    const id = input.id ?? randomUUID()
    const createdAt = new Date().toISOString()
    const recordingTrack = this.getRecordingTrack(input.recordingTrackId)
    if (!recordingTrack || recordingTrack.songId !== input.songId) throw new Error('RECORDING_TRACK_NOT_FOUND')
    return this.sqlite.transaction(() => {
      this.sqlite.prepare(`
        INSERT INTO recording_takes(
          id, song_id, recording_track_id, name, source_rel_path, preview_rel_path, peaks_rel_path, duration_ms,
          start_position_ms, end_position_ms, playback_rate, pitch_semitones, sample_rate, channels,
          alignment_offset_ms, backend, input_device_name, input_channels_json, interrupted, created_at, device_snapshot_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, input.songId, input.recordingTrackId, input.name, input.sourceRelPath, input.previewRelPath, input.peaksRelPath,
        Math.max(1, Math.round(input.durationMs)), input.startPositionMs, input.endPositionMs, input.playbackRate, input.pitchSemitones,
        input.sampleRate, input.channels, input.alignmentOffsetMs, input.backend, input.inputDeviceName,
        JSON.stringify(input.inputChannels), Number(Boolean(input.interrupted)), createdAt, JSON.stringify(input.deviceSnapshot)
      )
      this.sqlite.prepare(`
        UPDATE recording_tracks SET active_take_id = ?, updated_at = ? WHERE id = ?
      `).run(id, createdAt, input.recordingTrackId)
      // Publication rolls the file back on any exception. A failed readback
      // must roll back the row and previous take selection as well.
      const take = this.getRecordingTake(id)
      if (!take) throw new Error('RECORDING_TAKE_CREATE_FAILED')
      return take
    })()
  }

  updateRecordingTake(id: string, patch: { name?: string; alignmentOffsetMs?: number; previewRelPath?: string; peaksRelPath?: string | null }): RecordingTake {
    const updates: string[] = []
    const values: unknown[] = []
    if (patch.name !== undefined) { updates.push('name = ?'); values.push(patch.name) }
    if (patch.alignmentOffsetMs !== undefined) { updates.push('alignment_offset_ms = ?'); values.push(patch.alignmentOffsetMs) }
    if (patch.previewRelPath !== undefined) { updates.push('preview_rel_path = ?'); values.push(patch.previewRelPath) }
    if (patch.peaksRelPath !== undefined) { updates.push('peaks_rel_path = ?'); values.push(patch.peaksRelPath) }
    if (updates.length) this.sqlite.prepare(`UPDATE recording_takes SET ${updates.join(', ')} WHERE id = ?`).run(...values, id)
    const take = this.getRecordingTake(id)
    if (!take) throw new Error('RECORDING_TAKE_NOT_FOUND')
    return take
  }

  selectRecordingTake(recordingTrackId: string, takeId: string | null): void {
    const track = this.getRecordingTrack(recordingTrackId)
    if (!track) throw new Error('RECORDING_TRACK_NOT_FOUND')
    if (takeId) {
      const take = this.getRecordingTake(takeId)
      if (!take || take.recordingTrackId !== recordingTrackId) throw new Error('RECORDING_TAKE_NOT_FOUND')
    }
    const now = new Date().toISOString()
    this.sqlite.prepare('UPDATE recording_tracks SET active_take_id = ?, updated_at = ? WHERE id = ?').run(takeId, now, recordingTrackId)
  }

  updateRecordingTrackState(
    recordingTrackId: string,
    patch: Partial<Pick<RecordingTrackState, 'name' | 'gainDb' | 'muted' | 'solo'>>
  ): RecordingTrackState {
    const current = this.getRecordingTrack(recordingTrackId)
    if (!current) throw new Error('RECORDING_TRACK_NOT_FOUND')
    const next = { ...current, ...patch }
    const now = new Date().toISOString()
    this.sqlite.prepare(`
      UPDATE recording_tracks
      SET name = ?, gain_db = ?, muted = ?, solo = ?, updated_at = ?
      WHERE id = ?
    `).run(next.name, next.gainDb, Number(next.muted), Number(next.solo), now, recordingTrackId)
    return { ...next, updatedAt: now }
  }

  deleteRecordingTake(id: string): void {
    const take = this.getRecordingTake(id)
    this.sqlite.transaction(() => {
      this.sqlite.prepare('DELETE FROM recording_takes WHERE id = ?').run(id)
      if (take) {
        this.sqlite.prepare(`
          UPDATE recording_tracks
          SET muted = 0, solo = 0, updated_at = ?
          WHERE id = ? AND active_take_id IS NULL
        `).run(new Date().toISOString(), take.recordingTrackId)
      }
    })()
  }

  nextRecordingTakeName(recordingTrackId: string): string {
    const rows = this.sqlite.prepare('SELECT name FROM recording_takes WHERE recording_track_id = ?').all(recordingTrackId) as Array<{ name: string }>
    const names = new Set(rows.map((row) => row.name))
    for (let index = 1; index < 100_000; index += 1) {
      const candidate = `Take ${index}`
      if (!names.has(candidate)) return candidate
    }
    return `Take ${new Date().toISOString()}`
  }

  private recordingTakeRowToRecord = (row: RecordingTakeRow): RecordingTake => ({
    id: row.id,
    songId: row.song_id,
    recordingTrackId: row.recording_track_id ?? row.song_id,
    name: row.name,
    durationMs: row.duration_ms,
    startPositionMs: row.start_position_ms,
    endPositionMs: row.end_position_ms,
    playbackRate: row.playback_rate,
    pitchSemitones: row.pitch_semitones ?? 0,
    sampleRate: row.sample_rate,
    channels: row.channels,
    alignmentOffsetMs: row.alignment_offset_ms,
    backend: row.backend,
    inputDeviceName: row.input_device_name,
    inputChannels: JSON.parse(row.input_channels_json) as number[],
    deviceSnapshot: parseDeviceSnapshot(row),
    sourceMediaUrl: `bandbuddy-media://song/${row.song_id}/recording-source/${row.id}`,
    previewMediaUrl: `bandbuddy-media://song/${row.song_id}/recording-preview/${row.id}?alignment=${row.alignment_offset_ms}&effects=${encodeURIComponent(this.getRecordingTrack(row.recording_track_id ?? row.song_id)?.updatedAt ?? '')}`,
    peaksUrl: row.peaks_rel_path ? `bandbuddy-media://song/${row.song_id}/recording-peaks/${row.id}?alignment=${row.alignment_offset_ms}` : null,
    interrupted: Boolean(row.interrupted),
    createdAt: row.created_at
  })

  private recordingTrackRowToRecord = (row: RecordingTrackRow): RecordingTrackState => ({
    effects: row.effects_json ? trackEffectsSchema.parse(JSON.parse(row.effects_json)) : null,
    id: row.id,
    songId: row.song_id,
    name: row.name,
    activeTakeId: row.active_take_id,
    gainDb: row.gain_db,
    muted: Boolean(row.muted),
    solo: Boolean(row.solo),
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  })

  listRehearsals(): RehearsalSetSummary[] {
    const rows = this.sqlite.prepare(`
      SELECT
        rehearsal_sets.*,
        COUNT(rehearsal_items.id) AS item_count,
        SUM(CASE WHEN rehearsal_items.kind = 'song' THEN 1 ELSE 0 END) AS song_count
      FROM rehearsal_sets
      LEFT JOIN rehearsal_items ON rehearsal_items.rehearsal_id = rehearsal_sets.id
      GROUP BY rehearsal_sets.id
      ORDER BY COALESCE(rehearsal_sets.last_opened_at, rehearsal_sets.updated_at) DESC
    `).all() as Array<RehearsalSetRow & { item_count: number; song_count: number | null }>
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      itemCount: row.item_count,
      songCount: row.song_count ?? 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastOpenedAt: row.last_opened_at
    }))
  }

  createRehearsal(name = '新排练编排'): RehearsalSetDetail {
    const id = randomUUID()
    const now = new Date().toISOString()
    this.sqlite.prepare(`
      INSERT INTO rehearsal_sets(id, name, created_at, updated_at, last_opened_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, name, now, now, now)
    const rehearsal = this.getRehearsal(id)
    if (!rehearsal) throw new Error('REHEARSAL_CREATE_FAILED')
    return rehearsal
  }

  getRehearsal(id: string, markOpened = true): RehearsalSetDetail | null {
    const row = this.sqlite.prepare('SELECT * FROM rehearsal_sets WHERE id = ?').get(id) as RehearsalSetRow | undefined
    if (!row) return null
    if (markOpened) {
      const now = new Date().toISOString()
      this.sqlite.prepare('UPDATE rehearsal_sets SET last_opened_at = ? WHERE id = ?').run(now, id)
      row.last_opened_at = now
    }
    const itemRows = this.sqlite.prepare(
      'SELECT * FROM rehearsal_items WHERE rehearsal_id = ? ORDER BY sort_order'
    ).all(id) as RehearsalItemRow[]
    const items = itemRows.map((item): RehearsalItem => {
      if (item.kind === 'transition') return { id: item.id, kind: 'transition', durationMs: item.duration_ms }
      const song = item.song_id
        ? this.sqlite.prepare('SELECT * FROM songs WHERE id = ?').get(item.song_id) as SongRow | undefined
        : undefined
      return {
        id: item.id,
        kind: 'song',
        songId: item.song_id,
        title: song?.title ?? (item.title_snapshot || '歌曲不可用'),
        artist: song?.artist ?? item.artist_snapshot,
        durationMs: song?.duration_ms ?? item.duration_ms,
        artworkUrl: song?.artwork_rel_path ? `bandbuddy-media://song/${song.id}/artwork` : null,
        available: Boolean(song && song.status === 'ready' && song.active_separation_id)
      }
    })
    return {
      id: row.id,
      name: row.name,
      itemCount: items.length,
      songCount: items.filter((item) => item.kind === 'song').length,
      items,
      recordingTracks: this.getRehearsalRecordingTracks(id),
      recordingTakes: this.getRehearsalRecordingTakes(id),
      revisions: this.getRehearsalRevisions(id),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastOpenedAt: row.last_opened_at
    }
  }

  saveRehearsal(request: SaveRehearsalRequest): RehearsalSetDetail {
    const current = this.sqlite.prepare('SELECT id FROM rehearsal_sets WHERE id = ?').get(request.id) as { id: string } | undefined
    if (!current) throw new Error('REHEARSAL_NOT_FOUND')
    const now = new Date().toISOString()
    this.sqlite.transaction(() => {
      this.sqlite.prepare('UPDATE rehearsal_sets SET name = ?, updated_at = ? WHERE id = ?')
        .run(request.name, now, request.id)
      this.sqlite.prepare('DELETE FROM rehearsal_items WHERE rehearsal_id = ?').run(request.id)
      const insert = this.sqlite.prepare(`
        INSERT INTO rehearsal_items(
          id, rehearsal_id, kind, song_id, title_snapshot, artist_snapshot, duration_ms, sort_order
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      request.items.forEach((item, sortOrder) => {
        if (item.kind === 'transition') {
          insert.run(item.id, request.id, item.kind, null, '空白衔接', '', item.durationMs, sortOrder)
          return
        }
        const song = item.songId
          ? this.sqlite.prepare('SELECT title, artist, duration_ms FROM songs WHERE id = ?').get(item.songId) as {
            title: string; artist: string; duration_ms: number
          } | undefined
          : undefined
        insert.run(
          item.id,
          request.id,
          item.kind,
          song ? item.songId : null,
          song?.title ?? item.title,
          song?.artist ?? item.artist,
          song?.duration_ms ?? item.durationMs,
          sortOrder
        )
      })
    })()
    const result = this.getRehearsal(request.id, false)
    if (!result) throw new Error('REHEARSAL_NOT_FOUND')
    return result
  }

  duplicateRehearsal(rehearsalId: string, revisionId?: string): RehearsalSetDetail {
    const source = this.getRehearsal(rehearsalId, false)
    if (!source) throw new Error('REHEARSAL_NOT_FOUND')
    let sourceItems = source.items
    if (revisionId) {
      const revision = this.getRehearsalRevision(revisionId)
      if (!revision || revision.rehearsalId !== rehearsalId) throw new Error('REHEARSAL_REVISION_NOT_FOUND')
      sourceItems = revision.snapshot.items
    }
    const copy = this.createRehearsal(`${source.name} 副本`)
    const items = sourceItems.map((item): RehearsalItem => ({ ...item, id: randomUUID() }))
    return this.saveRehearsal({ id: copy.id, name: copy.name, items })
  }

  deleteRehearsalRecord(id: string): void {
    this.sqlite.prepare('DELETE FROM rehearsal_sets WHERE id = ?').run(id)
  }

  getRehearsalRevisions(rehearsalId: string): RehearsalRevision[] {
    const rows = this.sqlite.prepare(
      'SELECT * FROM rehearsal_revisions WHERE rehearsal_id = ? ORDER BY created_at DESC'
    ).all(rehearsalId) as RehearsalRevisionRow[]
    return rows.map(this.rehearsalRevisionRowToRecord)
  }

  getRehearsalRevision(id: string): RehearsalRevision | null {
    const row = this.sqlite.prepare('SELECT * FROM rehearsal_revisions WHERE id = ?').get(id) as RehearsalRevisionRow | undefined
    return row ? this.rehearsalRevisionRowToRecord(row) : null
  }

  getOrCreateRehearsalRevision(
    rehearsalId: string,
    fingerprint: string,
    snapshot: RehearsalRevisionSnapshot
  ): RehearsalRevision {
    const existing = this.sqlite.prepare(
      'SELECT * FROM rehearsal_revisions WHERE rehearsal_id = ? AND fingerprint = ?'
    ).get(rehearsalId, fingerprint) as RehearsalRevisionRow | undefined
    if (existing) return this.rehearsalRevisionRowToRecord(existing)
    const id = randomUUID()
    const createdAt = new Date().toISOString()
    this.sqlite.prepare(`
      INSERT INTO rehearsal_revisions(id, rehearsal_id, fingerprint, snapshot_json, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, rehearsalId, fingerprint, JSON.stringify(snapshot), createdAt)
    return { id, rehearsalId, fingerprint, snapshot, createdAt }
  }

  getRehearsalRecordingTracks(rehearsalId: string): RehearsalRecordingTrackState[] {
    const rows = this.sqlite.prepare(
      'SELECT * FROM rehearsal_recording_tracks WHERE rehearsal_id = ? ORDER BY sort_order, created_at'
    ).all(rehearsalId) as RehearsalRecordingTrackRow[]
    return rows.map(this.rehearsalRecordingTrackRowToRecord)
  }

  getRehearsalRecordingTrack(id: string): RehearsalRecordingTrackState | null {
    const row = this.sqlite.prepare('SELECT * FROM rehearsal_recording_tracks WHERE id = ?').get(id) as RehearsalRecordingTrackRow | undefined
    return row ? this.rehearsalRecordingTrackRowToRecord(row) : null
  }

  createRehearsalRecordingTrack(rehearsalId: string): RehearsalRecordingTrackState {
    if (!this.sqlite.prepare('SELECT id FROM rehearsal_sets WHERE id = ?').get(rehearsalId)) throw new Error('REHEARSAL_NOT_FOUND')
    const rows = this.sqlite.prepare(
      'SELECT name, sort_order FROM rehearsal_recording_tracks WHERE rehearsal_id = ? ORDER BY sort_order'
    ).all(rehearsalId) as Array<{ name: string; sort_order: number }>
    const names = new Set(rows.map((row) => row.name))
    let index = 1
    while (names.has(`录音轨 ${index}`)) index += 1
    const id = randomUUID()
    const now = new Date().toISOString()
    const sortOrder = rows.reduce((maximum, row) => Math.max(maximum, row.sort_order), -1) + 1
    this.sqlite.prepare(`
      INSERT INTO rehearsal_recording_tracks(
        id, rehearsal_id, name, active_take_id, gain_db, muted, solo, sort_order, created_at, updated_at
      ) VALUES (?, ?, ?, NULL, 0, 0, 0, ?, ?, ?)
    `).run(id, rehearsalId, `录音轨 ${index}`, sortOrder, now, now)
    const result = this.getRehearsalRecordingTrack(id)
    if (!result) throw new Error('REHEARSAL_RECORDING_TRACK_CREATE_FAILED')
    return result
  }

  updateRehearsalRecordingTrack(
    recordingTrackId: string,
    patch: Partial<Pick<RehearsalRecordingTrackState, 'name' | 'gainDb' | 'muted' | 'solo'>>
  ): RehearsalRecordingTrackState {
    const current = this.getRehearsalRecordingTrack(recordingTrackId)
    if (!current) throw new Error('REHEARSAL_RECORDING_TRACK_NOT_FOUND')
    const next = { ...current, ...patch }
    const now = new Date().toISOString()
    this.sqlite.prepare(`
      UPDATE rehearsal_recording_tracks
      SET name = ?, gain_db = ?, muted = ?, solo = ?, updated_at = ?
      WHERE id = ?
    `).run(next.name, next.gainDb, Number(next.muted), Number(next.solo), now, recordingTrackId)
    return { ...next, updatedAt: now }
  }

  getRehearsalRecordingTakes(rehearsalId: string): RehearsalRecordingTake[] {
    const rows = this.sqlite.prepare(
      'SELECT * FROM rehearsal_recording_takes WHERE rehearsal_id = ? ORDER BY created_at DESC'
    ).all(rehearsalId) as RehearsalRecordingTakeRow[]
    return rows.map(this.rehearsalRecordingTakeRowToRecord)
  }

  getRehearsalRecordingTake(id: string): RehearsalRecordingTake | null {
    const row = this.sqlite.prepare('SELECT * FROM rehearsal_recording_takes WHERE id = ?').get(id) as RehearsalRecordingTakeRow | undefined
    return row ? this.rehearsalRecordingTakeRowToRecord(row) : null
  }

  getRehearsalRecordingTakeFile(id: string): {
    rehearsalId: string
    sourceRelPath: string
    previewRelPath: string
  } | null {
    const row = this.sqlite.prepare(`
      SELECT rehearsal_id, source_rel_path, preview_rel_path
      FROM rehearsal_recording_takes WHERE id = ?
    `).get(id) as { rehearsal_id: string; source_rel_path: string; preview_rel_path: string } | undefined
    return row ? {
      rehearsalId: row.rehearsal_id,
      sourceRelPath: row.source_rel_path,
      previewRelPath: row.preview_rel_path
    } : null
  }

  createRehearsalRecordingTake(input: StoredRehearsalRecordingTakeInput): RehearsalRecordingTake {
    const track = this.getRehearsalRecordingTrack(input.recordingTrackId)
    if (!track || track.rehearsalId !== input.rehearsalId) throw new Error('REHEARSAL_RECORDING_TRACK_NOT_FOUND')
    const revision = this.getRehearsalRevision(input.revisionId)
    if (!revision || revision.rehearsalId !== input.rehearsalId) throw new Error('REHEARSAL_REVISION_NOT_FOUND')
    const id = input.id ?? randomUUID()
    const createdAt = new Date().toISOString()
    this.sqlite.transaction(() => {
      this.sqlite.prepare(`
        INSERT INTO rehearsal_recording_takes(
          id, rehearsal_id, recording_track_id, revision_id, timeline_fingerprint, name,
          source_rel_path, preview_rel_path, duration_ms, start_position_ms, end_position_ms,
          sample_rate, channels, alignment_offset_ms, input_device_name, input_channels_json,
          device_snapshot_json, interrupted, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, input.rehearsalId, input.recordingTrackId, input.revisionId, input.timelineFingerprint,
        input.name, input.sourceRelPath, input.previewRelPath, Math.round(input.durationMs),
        input.startPositionMs, input.endPositionMs, input.sampleRate, input.channels,
        input.alignmentOffsetMs, input.inputDeviceName, JSON.stringify(input.inputChannels),
        JSON.stringify(input.deviceSnapshot), Number(Boolean(input.interrupted)), createdAt
      )
      this.sqlite.prepare(`
        UPDATE rehearsal_recording_tracks SET active_take_id = ?, updated_at = ? WHERE id = ?
      `).run(id, createdAt, input.recordingTrackId)
    })()
    const result = this.getRehearsalRecordingTake(id)
    if (!result) throw new Error('REHEARSAL_RECORDING_TAKE_CREATE_FAILED')
    return result
  }

  updateRehearsalRecordingTake(
    id: string,
    patch: { name?: string; alignmentOffsetMs?: number; previewRelPath?: string }
  ): RehearsalRecordingTake {
    const updates: string[] = []
    const values: unknown[] = []
    if (patch.name !== undefined) { updates.push('name = ?'); values.push(patch.name) }
    if (patch.alignmentOffsetMs !== undefined) { updates.push('alignment_offset_ms = ?'); values.push(patch.alignmentOffsetMs) }
    if (patch.previewRelPath !== undefined) { updates.push('preview_rel_path = ?'); values.push(patch.previewRelPath) }
    if (updates.length) this.sqlite.prepare(
      `UPDATE rehearsal_recording_takes SET ${updates.join(', ')} WHERE id = ?`
    ).run(...values, id)
    const result = this.getRehearsalRecordingTake(id)
    if (!result) throw new Error('REHEARSAL_RECORDING_TAKE_NOT_FOUND')
    return result
  }

  selectRehearsalRecordingTake(recordingTrackId: string, takeId: string | null): void {
    const track = this.getRehearsalRecordingTrack(recordingTrackId)
    if (!track) throw new Error('REHEARSAL_RECORDING_TRACK_NOT_FOUND')
    if (takeId) {
      const take = this.getRehearsalRecordingTake(takeId)
      if (!take || take.recordingTrackId !== recordingTrackId) throw new Error('REHEARSAL_RECORDING_TAKE_NOT_FOUND')
    }
    this.sqlite.prepare(`
      UPDATE rehearsal_recording_tracks SET active_take_id = ?, updated_at = ? WHERE id = ?
    `).run(takeId, new Date().toISOString(), recordingTrackId)
  }

  deleteRehearsalRecordingTake(id: string): void {
    const take = this.getRehearsalRecordingTake(id)
    this.sqlite.transaction(() => {
      this.sqlite.prepare('DELETE FROM rehearsal_recording_takes WHERE id = ?').run(id)
      if (take) {
        this.sqlite.prepare(`
          UPDATE rehearsal_recording_tracks
          SET active_take_id = NULL, muted = 0, solo = 0, updated_at = ?
          WHERE id = ? AND active_take_id = ?
        `).run(new Date().toISOString(), take.recordingTrackId, id)
      }
    })()
  }

  nextRehearsalRecordingTakeName(recordingTrackId: string): string {
    const rows = this.sqlite.prepare(
      'SELECT name FROM rehearsal_recording_takes WHERE recording_track_id = ?'
    ).all(recordingTrackId) as Array<{ name: string }>
    const names = new Set(rows.map((row) => row.name))
    for (let index = 1; index < 100_000; index += 1) {
      const candidate = `Take ${index}`
      if (!names.has(candidate)) return candidate
    }
    return `Take ${new Date().toISOString()}`
  }

  private rehearsalRevisionRowToRecord = (row: RehearsalRevisionRow): RehearsalRevision => ({
    id: row.id,
    rehearsalId: row.rehearsal_id,
    fingerprint: row.fingerprint,
    snapshot: JSON.parse(row.snapshot_json) as RehearsalRevisionSnapshot,
    createdAt: row.created_at
  })

  private rehearsalRecordingTrackRowToRecord = (
    row: RehearsalRecordingTrackRow
  ): RehearsalRecordingTrackState => ({
    id: row.id,
    rehearsalId: row.rehearsal_id,
    name: row.name,
    activeTakeId: row.active_take_id,
    gainDb: row.gain_db,
    muted: Boolean(row.muted),
    solo: Boolean(row.solo),
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  })

  private rehearsalRecordingTakeRowToRecord = (
    row: RehearsalRecordingTakeRow
  ): RehearsalRecordingTake => {
    let deviceSnapshot: RecordingDeviceSnapshot
    try {
      deviceSnapshot = JSON.parse(row.device_snapshot_json) as RecordingDeviceSnapshot
    } catch {
      deviceSnapshot = {
        backend: 'wasapi-shared',
        inputDeviceId: '',
        inputDeviceName: row.input_device_name,
        outputDeviceId: '',
        outputDeviceName: '',
        inputChannels: JSON.parse(row.input_channels_json) as number[],
        sampleRate: row.sample_rate,
        bufferFrames: 0,
        latencyMs: 0,
        splitDevices: false,
        softwareMonitoring: false
      }
    }
    return {
      id: row.id,
      rehearsalId: row.rehearsal_id,
      recordingTrackId: row.recording_track_id,
      revisionId: row.revision_id,
      timelineFingerprint: row.timeline_fingerprint,
      name: row.name,
      durationMs: row.duration_ms,
      startPositionMs: row.start_position_ms,
      endPositionMs: row.end_position_ms,
      sampleRate: row.sample_rate,
      channels: row.channels,
      alignmentOffsetMs: row.alignment_offset_ms,
      inputDeviceName: row.input_device_name,
      inputChannels: JSON.parse(row.input_channels_json) as number[],
      deviceSnapshot,
      sourceMediaUrl: `bandbuddy-media://rehearsal/${row.rehearsal_id}/recording-source/${row.id}`,
      previewMediaUrl: `bandbuddy-media://rehearsal/${row.rehearsal_id}/recording-preview/${row.id}?alignment=${row.alignment_offset_ms}`,
      interrupted: Boolean(row.interrupted),
      createdAt: row.created_at
    }
  }

  getArtworkRelative(songId: string): string | null {
    const row = this.sqlite.prepare('SELECT artwork_rel_path FROM songs WHERE id = ?').get(songId) as { artwork_rel_path: string | null } | undefined
    return row?.artwork_rel_path ?? null
  }

  getVideoRelative(songId: string): string | null {
    const row = this.sqlite.prepare('SELECT video_rel_path FROM songs WHERE id = ?').get(songId) as { video_rel_path: string | null } | undefined
    return row?.video_rel_path ?? null
  }

  setVideoRelative(songId: string, relativePath: string): void {
    this.sqlite.prepare('UPDATE songs SET video_rel_path = ?, updated_at = ? WHERE id = ?')
      .run(relativePath, new Date().toISOString(), songId)
  }

  deleteSongRecord(id: string): void {
    this.sqlite.prepare('DELETE FROM songs WHERE id = ?').run(id)
  }

  hasActiveJobs(): boolean {
    const row = this.sqlite.prepare(`SELECT COUNT(*) AS count FROM jobs WHERE type != 'transcribe' AND status IN ('queued', ${RUNNING_JOB_STATUS_PARAMS})`).get(...RUNNING_JOB_STATUSES) as { count: number }
    return row.count > 0
  }

  private jobRowToRecord = (row: JobRow): JobRecord => ({
    scoreProjectId: row.score_project_id ?? null,
    id: row.id,
    songId: row.song_id,
    type: row.type,
    status: row.status,
    phase: row.phase,
    progress: row.progress,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at
  })
}
