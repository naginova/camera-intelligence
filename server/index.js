import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { config } from './config.js';
import { CameraStore, toPublic } from './cameraStore.js';
import { StreamManager } from './streamManager.js';
import { createLogger } from './logger.js';

const log = createLogger('server');

const store = new CameraStore(config.dataDir);
await store.load();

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
  broadcastCameras();
  res.json({ camera: cameraView(camera) });
});

app.delete('/api/cameras/:id', async (req, res) => {
  const camera = await store.remove(req.params.id);
  streams.remove(camera.id, { silent: true });
  log.info(`Camera removed: "${camera.name}"`);
  broadcastCameras();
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

server.listen(config.port, config.host, () => {
  const shown = config.host === '0.0.0.0' ? 'localhost' : config.host;
  log.info(`Camera Intelligence console running at http://${shown}:${config.port}`);
  log.info(`Using ffmpeg: ${config.ffmpegPath}`);
});

server.on('error', (err) => {
  log.error(err.code === 'EADDRINUSE' ? `Port ${config.port} is already in use. Set PORT to another value.` : err.message);
  process.exit(1);
});

function shutdown(signal) {
  log.info(`${signal} received, shutting down.`);
  clearInterval(heartbeat);
  streams.stopAll();
  for (const client of wss.clients) client.terminate();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
