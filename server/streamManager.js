import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { buildRtspUrl } from './cameraStore.js';
import { createLogger } from './logger.js';

const log = createLogger('stream');

const SOI = Buffer.from([0xff, 0xd8]); // JPEG start-of-image
const EOI = Buffer.from([0xff, 0xd9]); // JPEG end-of-image
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;

/**
 * Translates ffmpeg stderr output into an operator-friendly message.
 * @param {string[]} lines recent stderr lines, oldest first
 */
export function describeFfmpegError(lines) {
  if (!lines.length) return 'Stream unavailable.';
  const text = lines.join('\n').toLowerCase();
  if (text.includes('401') || text.includes('unauthorized')) return 'Authentication failed. Check username and password.';
  if (text.includes('403') || text.includes('forbidden')) return 'Access denied by the camera.';
  if (text.includes('404') || text.includes('not found')) return 'Stream path not found on the camera.';
  if (text.includes('connection refused') || text.includes('error number -10061')) {
    return 'Connection refused. Check the IP address and RTSP port.';
  }
  if (text.includes('timed out') || text.includes('timeout') || text.includes('error number -138') || text.includes('error number -10060')) {
    return 'Connection timed out. The camera is unreachable — check the IP address, port and network.';
  }
  if (text.includes('no route to host') || text.includes('unreachable')) return 'Network unreachable.';
  if (text.includes('name or service not known') || text.includes('could not resolve') || text.includes('no such host') || text.includes('-11001')) {
    return 'Hostname could not be resolved.';
  }
  if (text.includes('invalid data')) return 'The camera returned an unsupported or invalid stream.';
  if (text.includes('ffmpeg executable not found')) return 'ffmpeg executable not found. Reinstall dependencies or set FFMPEG_PATH.';
  const line = lines[lines.length - 1];
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

class CameraStream extends EventEmitter {
  constructor(camera, options) {
    super();
    this.camera = camera;
    this.options = options;
    this.proc = null;
    this.stopped = true;
    this.buffer = Buffer.alloc(0);
    this.retryDelay = options.reconnectMinMs;
    this.retryTimer = null;
    this.lastFrameAt = 0;
    this.frameCount = 0;
    this.errorLines = [];
    this.status = { state: 'stopped', detail: '', fps: 0, since: Date.now() };
  }

  setStatus(state, detail = '') {
    const changed = state !== this.status.state || detail !== this.status.detail;
    this.status = { ...this.status, state, detail, since: changed ? Date.now() : this.status.since };
    if (state !== 'online') this.status.fps = 0;
    if (changed) this.emit('status', this.status);
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.spawn();
    this.monitor = setInterval(() => this.checkHealth(), 2000);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearInterval(this.monitor);
    this.kill();
    this.setStatus('stopped');
  }

  kill() {
    if (this.proc) {
      const proc = this.proc;
      this.proc = null;
      proc.stdout.removeAllListeners();
      proc.stderr.removeAllListeners();
      try {
        proc.kill('SIGKILL');
      } catch {
        /* already exited */
      }
    }
  }

  buildArgs() {
    const { camera, options } = this;
    return [
      '-hide_banner',
      '-loglevel', 'error',
      '-rtsp_transport', camera.transport,
      '-timeout', '10000000', // socket I/O timeout, microseconds
      '-fflags', 'nobuffer',
      '-flags', 'low_delay',
      '-i', buildRtspUrl(camera),
      '-an',
      '-vf', `fps=${camera.fps},scale=${options.width}:-2`,
      '-f', 'image2pipe',
      '-c:v', 'mjpeg',
      '-q:v', String(options.jpegQuality),
      'pipe:1',
    ];
  }

  spawn() {
    if (this.stopped) return;
    this.setStatus(this.lastFrameAt ? 'reconnecting' : 'connecting');
    this.buffer = Buffer.alloc(0);
    this.errorLines = [];
    this.spawnedAt = Date.now();

    let proc;
    try {
      proc = spawn(this.options.ffmpegPath, this.buildArgs(), {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      this.setStatus('error', `Unable to start ffmpeg: ${err.message}`);
      this.scheduleRetry();
      return;
    }
    this.proc = proc;

    proc.stdout.on('data', (chunk) => this.onData(chunk));
    proc.stderr.on('data', (chunk) => {
      const lines = chunk.toString().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      // Strip ffmpeg's "[tcp @ 0x...]" prefixes and keep the most recent lines.
      for (const line of lines) this.errorLines.push(line.replace(/^\[[^\]]+\]\s*/, ''));
      if (this.errorLines.length > 12) this.errorLines.splice(0, this.errorLines.length - 12);
    });
    proc.on('error', (err) => {
      this.errorLines.push(err.code === 'ENOENT' ? 'ffmpeg executable not found.' : err.message);
    });
    proc.on('close', (code) => {
      if (this.proc !== proc) return; // killed intentionally or superseded
      this.proc = null;
      if (this.stopped) return;
      const detail = this.errorLines.length
        ? describeFfmpegError(this.errorLines)
        : code === 0 ? 'The camera ended the stream.' : 'Stream unavailable.';
      log.warn(`"${this.camera.name}" stream exited (code ${code}): ${this.errorLines.at(-1) || 'no output'}`);
      this.setStatus('error', detail);
      this.scheduleRetry();
    });
  }

  scheduleRetry() {
    if (this.stopped) return;
    clearTimeout(this.retryTimer);
    const delay = this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, this.options.reconnectMaxMs);
    this.retryTimer = setTimeout(() => this.spawn(), delay);
  }

  onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;

    for (;;) {
      const start = this.buffer.indexOf(SOI);
      if (start === -1) {
        this.buffer = Buffer.alloc(0);
        return;
      }
      const end = this.buffer.indexOf(EOI, start + 2);
      if (end === -1) {
        if (start > 0) this.buffer = this.buffer.subarray(start);
        if (this.buffer.length > MAX_BUFFER_BYTES) this.buffer = Buffer.alloc(0);
        return;
      }
      const frame = Buffer.from(this.buffer.subarray(start, end + 2));
      this.buffer = this.buffer.subarray(end + 2);
      this.onFrame(frame);
    }
  }

  onFrame(frame) {
    this.lastFrameAt = Date.now();
    this.frameCount += 1;
    if (this.status.state !== 'online') {
      this.retryDelay = this.options.reconnectMinMs;
      this.fpsWindowStart = Date.now();
      this.fpsWindowFrames = 0;
      log.info(`"${this.camera.name}" is live.`);
      this.setStatus('online');
    }
    this.fpsWindowFrames += 1;
    this.emit('frame', frame);
  }

  checkHealth() {
    if (this.stopped || !this.proc) return;
    const now = Date.now();

    if (this.status.state === 'online') {
      const elapsed = now - this.fpsWindowStart;
      if (elapsed >= 4000) {
        const fps = Math.round((this.fpsWindowFrames / elapsed) * 10000) / 10;
        this.fpsWindowStart = now;
        this.fpsWindowFrames = 0;
        if (fps !== this.status.fps) {
          this.status = { ...this.status, fps };
          this.emit('status', this.status);
        }
      }
    }

    const reference = Math.max(this.lastFrameAt, this.spawnedAt);
    if (now - reference > this.options.stallTimeoutMs) {
      log.warn(`"${this.camera.name}" stalled; restarting stream.`);
      this.kill();
      this.setStatus('error', this.errorLines.length ? describeFfmpegError(this.errorLines) : 'No video received from the camera.');
      this.scheduleRetry();
    }
  }
}

/**
 * Owns one CameraStream per enabled camera and re-emits:
 *   'frame'  (cameraId, jpegBuffer)
 *   'status' (cameraId, status)
 */
export class StreamManager extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.streams = new Map();
  }

  /** Starts, restarts or stops the stream to match the camera's current configuration. */
  sync(camera) {
    this.remove(camera.id, { silent: true });
    if (!camera.enabled) {
      this.emit('status', camera.id, { state: 'disabled', detail: '', fps: 0, since: Date.now() });
      return;
    }
    const stream = new CameraStream(camera, this.options);
    stream.on('frame', (frame) => this.emit('frame', camera.id, frame));
    stream.on('status', (status) => this.emit('status', camera.id, status));
    this.streams.set(camera.id, stream);
    stream.start();
  }

  remove(id, { silent = false } = {}) {
    const stream = this.streams.get(id);
    if (!stream) return;
    stream.removeAllListeners();
    stream.stop();
    this.streams.delete(id);
    if (!silent) this.emit('removed', id);
  }

  status(id) {
    return this.streams.get(id)?.status ?? { state: 'disabled', detail: '', fps: 0, since: Date.now() };
  }

  stopAll() {
    for (const id of [...this.streams.keys()]) this.remove(id, { silent: true });
  }
}
