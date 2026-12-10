import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ffmpegStatic from 'ffmpeg-static';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function intFromEnv(name, fallback) {
  const value = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(value) ? value : fallback;
}

export const config = {
  rootDir,
  publicDir: path.join(rootDir, 'public'),
  dataDir: process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(rootDir, 'data'),
  // Where MP4 recordings are saved. Defaults to <dataDir>/recordings.
  recordingsDir: process.env.RECORDINGS_DIR ? path.resolve(process.env.RECORDINGS_DIR) : null,

  // Bind to localhost by default. Set HOST=0.0.0.0 to expose the console on your LAN.
  host: process.env.HOST || '127.0.0.1',
  port: intFromEnv('PORT', 8080),

  // Use a system ffmpeg by setting FFMPEG_PATH; otherwise the bundled static build is used.
  ffmpegPath: process.env.FFMPEG_PATH || ffmpegStatic,

  stream: {
    // Width (px) frames are scaled to before being sent to the browser.
    width: intFromEnv('STREAM_WIDTH', 960),
    // JPEG quality for ffmpeg's mjpeg encoder: 2 (best) – 31 (worst).
    jpegQuality: intFromEnv('STREAM_JPEG_QUALITY', 6),
    // Kill and restart a stream that has produced no frames for this long.
    stallTimeoutMs: intFromEnv('STREAM_STALL_TIMEOUT_MS', 20000),
    reconnectMinMs: 2000,
    reconnectMaxMs: 30000,
  },

  // Per-client WebSocket send buffer limit; frames are dropped for slow clients beyond it.
  wsMaxBufferedBytes: 4 * 1024 * 1024,
};
