import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { config } from './config.js';
import { CameraStore, toPublic, ValidationError } from './cameraStore.js';
import { StreamManager } from './streamManager.js';
import { SettingsStore } from './settingsStore.js';
import { RecordingManager } from './recorder.js';
import { createLogger } from './logger.js';

const log = createLogger('server');

const store = new CameraStore(config.dataDir);
await store.load();

const settingsStore = new SettingsStore(config.dataDir);
await settingsStore.load();

const recordingsDir = config.recordingsDir || path.join(config.dataDir, 'recordings');
const recorder = new RecordingManager({ ffmpegPath: config.ffmpegPath, dir: recordingsDir });
await recorder.load();

const streams = new StreamManager({ ffmpegPath: config.ffmpegPath, ...config.stream });

const cameraView = (camera) => ({ ...toPublic(camera), status: streams.status(camera.id) });
const cameraList = () => store.list().map(cameraView);

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

const nodeModules = path.join(config.rootDir, 'node_modules');
app.use('/vendor/tfjs', express.static(path.join(nodeModules, '@tensorflow/tfjs/dist')));
app.use('/vendor/coco-ssd', express.static(path.join(nodeModules, '@tensorflow-models/coco-ssd/dist')));
app.use(express.static(config.publicDir, { extensions: ['html'] }));
// Recorded MP4 files (supports HTTP range requests for seeking in the player).
app.use('/media/recordings', express.static(recordingsDir, { index: false, dotfiles: 'deny' }));

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, uptime: process.uptime(), cameras: store.list().length });
});

app.get('/api/cameras', (_req, res) => {
  res.json({ cameras: cameraList() });
});

app.get('/api/cameras/:id', (req, res) => {
  res.json({ camera: cameraView(store.get(req.params.id)) });
});

app.post('/api/cameras', async (req, res) => {
  const camera = await store.create(req.body ?? {});
  log.info(`Camera added: "${camera.name}" (${camera.host}:${camera.port})`);
  streams.sync(camera);
  broadcastCameras();
  res.status(201).json({ camera: cameraView(camera) });
});

app.put('/api/cameras/order', async (req, res) => {
  await store.reorder(req.body?.ids);
  broadcastCameras();
  res.json({ cameras: cameraList() });
});

app.put('/api/cameras/:id', async (req, res) => {
  const camera = await store.update(req.params.id, req.body ?? {});
  log.info(`Camera updated: "${camera.name}"`);
  streams.sync(camera);
  if (!camera.enabled) await recorder.stopCamera(camera.id);
  broadcastCameras();
  res.json({ camera: cameraView(camera) });
});

app.delete('/api/cameras/:id', async (req, res) => {
  const camera = await store.remove(req.params.id);
  streams.remove(camera.id, { silent: true });
  await recorder.stopCamera(camera.id);
  log.info(`Camera removed: "${camera.name}"`);
  broadcastCameras();
  res.status(204).end();
});

// ---- Settings -------------------------------------------------------------
app.get('/api/settings', (_req, res) => {
  res.json({ settings: settingsStore.get() });
});

app.put('/api/settings', async (req, res) => {
  const settings = await settingsStore.update(req.body ?? {});
  log.info(`Settings updated: recording ${settings.recording.mode}, ${settings.recording.durationMinutes} min`);
  broadcastJson({ type: 'settings', settings });
  recorder.applyRetention(settings.recording.retentionDays).catch((err) => log.error('Retention failed', err));
  res.json({ settings });
});

// ---- Recordings -------------------------------------------------------------
const TRIGGERS = ['manual', 'person', 'fire'];

app.get('/api/recordings', (_req, res) => {
  res.json({ recordings: recorder.list() });
});

/**
 * Starts a recording. trigger 'manual' always records; 'person' / 'fire' record only in
 * automatic mode with that trigger enabled (the response says why when skipped).
 */
app.post('/api/cameras/:id/recordings', (req, res) => {
  const camera = store.get(req.params.id);
  const trigger = req.body?.trigger ?? 'manual';
  if (!TRIGGERS.includes(trigger)) throw new ValidationError('Unknown recording trigger.', 'trigger');
  if (!camera.enabled) throw Object.assign(new Error('The camera stream is disabled.'), { status: 409 });

  const rec = settingsStore.get().recording;
  if (trigger !== 'manual') {
    if (rec.mode !== 'auto') return res.json({ recording: null, skipped: 'Recording is in manual mode.' });
    if ((trigger === 'person' && !rec.triggerPerson) || (trigger === 'fire' && !rec.triggerFire)) {
      return res.json({ recording: null, skipped: `Recording on ${trigger} detection is turned off.` });
    }
  }
  const result = recorder.start(camera, { trigger, durationSec: rec.durationMinutes * 60 });
  res.status(result.alreadyRecording ? 200 : 201).json(result);
});

app.post('/api/recordings/:id/stop', async (req, res) => {
  recorder.get(req.params.id);
  const recording = await recorder.stop(req.params.id);
  res.json({ recording });
});

app.get('/api/recordings/:id/download', (req, res) => {
  const recording = recorder.get(req.params.id);
  res.download(recorder.filePath(recording), recording.file);
});

app.delete('/api/recordings/:id', async (req, res) => {
  await recorder.remove(req.params.id);
  res.status(204).end();
});

app.use('/api', (_req, res) => res.status(404).json({ error: 'Endpoint not found.' }));

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (err.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'Request body is not valid JSON.' });
    return;
  }
  const status = err.status && err.status < 500 ? err.status : 500;
  if (status === 500) log.error('Unhandled request error', err);
  res.status(status).json({ error: status === 500 ? 'Internal server error.' : err.message, field: err.field });
});

// ---------------------------------------------------------------------------
// WebSocket: live frames (binary) and status updates (JSON)
//   Binary frame layout: [1 byte id length][camera id (ASCII)][JPEG bytes]
// ---------------------------------------------------------------------------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', perMessageDeflate: false });

function broadcastJson(message) {
  const payload = JSON.stringify(message);
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) client.send(payload);
  }
}

function broadcastCameras() {
  broadcastJson({ type: 'cameras', cameras: cameraList() });
}

streams.on('status', (id, status) => broadcastJson({ type: 'status', id, status }));
recorder.on('update', (recording) => broadcastJson({ type: 'recording', recording }));
recorder.on('removed', (id) => broadcastJson({ type: 'recordingRemoved', id }));

streams.on('frame', (id, jpeg) => {
  if (wss.clients.size === 0) return;
  const idBytes = Buffer.from(id, 'ascii');
  const packet = Buffer.concat([Buffer.from([idBytes.length]), idBytes, jpeg]);
  for (const client of wss.clients) {
    // Drop frames for slow clients instead of letting latency accumulate.
    if (client.readyState === WebSocket.OPEN && client.bufferedAmount < config.wsMaxBufferedBytes) {
      client.send(packet, { binary: true });
    }
  }
});

wss.on('connection', (socket) => {
  socket.isAlive = true;
  socket.on('pong', () => {
    socket.isAlive = true;
  });
  socket.send(JSON.stringify({ type: 'settings', settings: settingsStore.get() }));
  socket.send(JSON.stringify({ type: 'recordings', recordings: recorder.list() }));
  socket.send(JSON.stringify({ type: 'cameras', cameras: cameraList() }));
});

const heartbeat = setInterval(() => {
  for (const socket of wss.clients) {
    if (!socket.isAlive) {
      socket.terminate();
      continue;
    }
    socket.isAlive = false;
    socket.ping();
  }
}, 30000);

// ---------------------------------------------------------------------------
// Startup / shutdown
// ---------------------------------------------------------------------------
for (const camera of store.list()) streams.sync(camera);

const runRetention = () => recorder.applyRetention(settingsStore.get().recording.retentionDays)
  .catch((err) => log.error('Retention failed', err));
runRetention();
const retentionTimer = setInterval(runRetention, 60 * 60 * 1000);

server.listen(config.port, config.host, () => {
  const shown = config.host === '0.0.0.0' ? 'localhost' : config.host;
  log.info(`Camera Intelligence console running at http://${shown}:${config.port}`);
  log.info(`Using ffmpeg: ${config.ffmpegPath}`);
  log.info(`Recordings folder: ${recordingsDir}`);
});

server.on('error', (err) => {
  log.error(err.code === 'EADDRINUSE' ? `Port ${config.port} is already in use. Set PORT to another value.` : err.message);
  process.exit(1);
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`${signal} received, shutting down.`);
  setTimeout(() => process.exit(0), 10000).unref();
  clearInterval(heartbeat);
  clearInterval(retentionTimer);
  streams.stopAll();
  await recorder.stopAll(); // finalize MP4 files before exiting
  for (const client of wss.clients) client.terminate();
  server.close(() => process.exit(0));
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
