import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildRtspUrl, NotFoundError } from './cameraStore.js';
import { describeFfmpegError } from './streamManager.js';
import { createLogger } from './logger.js';

const log = createLogger('recorder');

const GRACEFUL_STOP_MS = 6000;
const MIN_VALID_BYTES = 1024;

const pad = (n) => String(n).padStart(2, '0');
function fileStamp(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}
function safeName(name) {
  return name.normalize('NFKD').replace(/[^\w-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'camera';
}

/**
 * Records camera streams to MP4 with a dedicated ffmpeg process per recording.
 * Video is stream-copied (no re-encoding, original quality); audio, if present, is
 * converted to AAC. Fragmented MP4 keeps files playable even after an abrupt stop.
 *
 * Emits 'update' (recording) and 'removed' (id).
 */
export class RecordingManager extends EventEmitter {
  constructor({ ffmpegPath, dir }) {
    super();
    this.ffmpegPath = ffmpegPath;
    this.dir = dir;
    this.indexFile = path.join(dir, 'index.json');
    this.recordings = []; // newest first
    this.active = new Map(); // recording id -> { proc, timer }
    this.writeQueue = Promise.resolve();
  }

  async load() {
    await fs.mkdir(this.dir, { recursive: true });
    try {
      const parsed = JSON.parse(await fs.readFile(this.indexFile, 'utf8'));
      this.recordings = Array.isArray(parsed.recordings) ? parsed.recordings : [];
    } catch (err) {
      if (err.code !== 'ENOENT') log.warn(`Recording index unreadable, starting fresh: ${err.message}`);
      this.recordings = [];
    }
    // Recordings that were running when the server stopped.
    for (const rec of this.recordings) {
      if (rec.status === 'recording') {
        rec.status = 'interrupted';
        rec.endedAt = rec.endedAt || rec.startedAt;
        rec.size = await this.fileSize(rec.file);
      }
    }
    await this.persist();
  }

  list() {
    return this.recordings;
  }

  get(id) {
    const rec = this.recordings.find((r) => r.id === id);
    if (!rec) throw new NotFoundError('Recording not found.');
    return rec;
  }

  filePath(rec) {
    return path.join(this.dir, rec.file);
  }

  activeFor(cameraId) {
    return this.recordings.find((r) => r.cameraId === cameraId && r.status === 'recording');
  }

  async fileSize(file) {
    try {
      return (await fs.stat(path.join(this.dir, file))).size;
    } catch {
      return 0;
    }
  }

  /**
   * Starts recording a camera. If it is already recording, the running recording is
   * returned instead (one recording per camera at a time).
   */
  start(camera, { trigger, durationSec }) {
    const running = this.activeFor(camera.id);
    if (running) return { recording: running, alreadyRecording: true };

    const now = new Date();
    const rec = {
      id: crypto.randomUUID(),
      cameraId: camera.id,
      cameraName: camera.name,
      trigger, // 'person' | 'fire' | 'manual'
      file: `${fileStamp(now)}_${safeName(camera.name)}_${trigger}.mp4`,
      status: 'recording',
      startedAt: now.toISOString(),
      endedAt: null,
      plannedDurationSec: durationSec,
      size: 0,
      error: '',
    };

    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-rtsp_transport', camera.transport,
      '-timeout', '10000000',
      '-i', buildRtspUrl(camera),
      '-map', '0:v:0',
      '-map', '0:a:0?',
      '-c:v', 'copy',
      '-c:a', 'aac',
      '-b:a', '64k',
      '-t', String(durationSec),
      '-avoid_negative_ts', 'make_zero',
      '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4',
      '-y', this.filePath(rec),
    ];

    this.recordings.unshift(rec);
    this.launch(rec, args);
    log.info(`Recording started: "${camera.name}" (${trigger}, ${Math.round(durationSec / 60)} min) -> ${rec.file}`);
    this.changed(rec);
    return { recording: rec, alreadyRecording: false };
  }

  /** Exposed separately so tests can substitute the ffmpeg input. */
  launch(rec, args) {
    const errorLines = [];
    let proc;
    try {
      proc = spawn(this.ffmpegPath, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    } catch (err) {
      this.finish(rec, 'failed', `Unable to start ffmpeg: ${err.message}`);
      return;
    }
    proc.stderr.on('data', (chunk) => {
      for (const line of chunk.toString().split(/\r?\n/)) {
        if (line.trim()) errorLines.push(line.trim().replace(/^\[[^\]]+\]\s*/, ''));
      }
      if (errorLines.length > 12) errorLines.splice(0, errorLines.length - 12);
    });
    proc.stdin.on('error', () => {});
    proc.on('error', (err) => errorLines.push(err.code === 'ENOENT' ? 'ffmpeg executable not found.' : err.message));

    // Safety net: if ffmpeg hangs past its planned duration, stop it.
    const timer = setTimeout(() => this.stop(rec.id).catch(() => {}), (rec.plannedDurationSec + 30) * 1000);
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    this.active.set(rec.id, { proc, timer, done });

    proc.on('close', async (code) => {
      clearTimeout(timer);
      this.active.delete(rec.id);
      const size = await this.fileSize(rec.file);
      rec.size = size;
      if (size >= MIN_VALID_BYTES) {
        this.finish(rec, 'completed', '');
      } else {
        await fs.rm(this.filePath(rec), { force: true });
        const reason = describeFfmpegError(errorLines.length ? errorLines : [`ffmpeg exited with code ${code}.`]);
        log.warn(`Recording failed for "${rec.cameraName}": ${errorLines.at(-1) || `exit code ${code}`}`);
        this.finish(rec, 'failed', reason);
      }
      resolveDone(rec);
    });
  }

  finish(rec, status, error) {
    rec.status = status;
    rec.error = error;
    rec.endedAt = new Date().toISOString();
    if (status === 'completed') log.info(`Recording saved: ${rec.file} (${(rec.size / 1048576).toFixed(1)} MB)`);
    this.changed(rec);
  }

  /** Stops a recording gracefully (ffmpeg 'q'), forcing it after a timeout. */
  async stop(id) {
    const handle = this.active.get(id);
    if (!handle) return this.get(id);
    const { proc, done } = handle;
    const force = setTimeout(() => proc.kill('SIGKILL'), GRACEFUL_STOP_MS);
    try {
      proc.stdin.write('q');
      proc.stdin.end();
    } catch {
      proc.kill('SIGKILL');
    }
    const rec = await done;
    clearTimeout(force);
    return rec;
  }

  async remove(id) {
    const rec = this.get(id);
    if (this.active.has(id)) await this.stop(id);
    await fs.rm(this.filePath(rec), { force: true });
    this.recordings = this.recordings.filter((r) => r.id !== id);
    await this.persist();
    this.emit('removed', id);
  }

  /** Stops recordings of a camera that is removed or disabled. */
  async stopCamera(cameraId) {
    const running = this.activeFor(cameraId);
    if (running) await this.stop(running.id);
  }

  async stopAll() {
    await Promise.all([...this.active.keys()].map((id) => this.stop(id)));
  }

  /** Deletes finished recordings older than the retention period. */
  async applyRetention(retentionDays) {
    if (!retentionDays) return 0;
    const cutoff = Date.now() - retentionDays * 86400000;
    const expired = this.recordings.filter((r) => r.status !== 'recording' && Date.parse(r.startedAt) < cutoff);
    for (const rec of expired) {
      await fs.rm(this.filePath(rec), { force: true });
      this.emit('removed', rec.id);
    }
    if (expired.length) {
      const ids = new Set(expired.map((r) => r.id));
      this.recordings = this.recordings.filter((r) => !ids.has(r.id));
      await this.persist();
      log.info(`Retention: deleted ${expired.length} recording(s) older than ${retentionDays} days.`);
    }
    return expired.length;
  }

  changed(rec) {
    this.persist().catch((err) => log.error('Failed to save recording index', err));
    this.emit('update', rec);
  }

  persist() {
    const snapshot = JSON.stringify({ version: 1, recordings: this.recordings }, null, 2);
    this.writeQueue = this.writeQueue
      .catch(() => {})
      .then(async () => {
        const tmp = `${this.indexFile}.${process.pid}.tmp`;
        await fs.writeFile(tmp, snapshot, 'utf8');
        await fs.rename(tmp, this.indexFile);
      });
    return this.writeQueue;
  }
}
