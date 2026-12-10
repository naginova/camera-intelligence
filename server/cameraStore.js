import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export class ValidationError extends Error {
  constructor(message, field) {
    super(message);
    this.name = 'ValidationError';
    this.status = 400;
    this.field = field;
  }
}

export class NotFoundError extends Error {
  constructor(message = 'Camera not found.') {
    super(message);
    this.name = 'NotFoundError';
    this.status = 404;
  }
}

const HOST_PATTERN = /^[A-Za-z0-9.\-:]+$/;

function str(value, field, { required = false, max = 256, label = field } = {}) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') throw new ValidationError(`${label} must be text.`, field);
  const trimmed = value.trim();
  if (required && !trimmed) throw new ValidationError(`${label} is required.`, field);
  if (trimmed.length > max) throw new ValidationError(`${label} must be ${max} characters or fewer.`, field);
  return trimmed;
}

function int(value, field, { min, max, fallback, label = field }) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ValidationError(`${label} must be a whole number between ${min} and ${max}.`, field);
  }
  return n;
}

function bool(value, fallback) {
  if (value === undefined || value === null) return fallback;
  return value === true || value === 'true' || value === 1 || value === 'on';
}

/**
 * Validates user input and merges it onto an existing record (for updates).
 * Password semantics: undefined / empty string keeps the stored password.
 */
function normalize(input, existing = {}) {
  const pick = (key) => (input[key] !== undefined ? input[key] : existing[key]);

  const name = str(pick('name'), 'name', { required: true, max: 64, label: 'Display name' });

  const host = str(pick('host'), 'host', { required: true, max: 253, label: 'IP address / hostname' });
  if (!HOST_PATTERN.test(host)) {
    throw new ValidationError('IP address / hostname contains invalid characters.', 'host');
  }

  const port = int(pick('port'), 'port', { min: 1, max: 65535, fallback: 554, label: 'Port' });
  const username = str(pick('username'), 'username', { max: 128, label: 'Username' });

  let password = existing.password ?? '';
  if (typeof input.password === 'string' && input.password !== '') {
    password = str(input.password, 'password', { max: 128, label: 'Password' });
  }
  if (input.clearPassword === true) password = '';

  let streamPath = str(pick('path'), 'path', { max: 256, label: 'Stream path' }) || '/';
  if (/\s/.test(streamPath)) throw new ValidationError('Stream path must not contain spaces.', 'path');
  if (!streamPath.startsWith('/')) streamPath = `/${streamPath}`;

  const transport = (pick('transport') || 'tcp').toString().toLowerCase();
  if (!['tcp', 'udp'].includes(transport)) {
    throw new ValidationError('Transport must be TCP or UDP.', 'transport');
  }

  const fps = int(pick('fps'), 'fps', { min: 1, max: 25, fallback: 8, label: 'Frame rate' });

  return {
    name,
    host,
    port,
    username,
    password,
    path: streamPath,
    transport,
    fps,
    enabled: bool(pick('enabled'), true),
    detectPerson: bool(pick('detectPerson'), true),
    detectFire: bool(pick('detectFire'), true),
  };
}

export function buildRtspUrl(camera, { mask = false } = {}) {
  const host = camera.host.includes(':') ? `[${camera.host}]` : camera.host;
  let auth = '';
  if (camera.username) {
    const user = encodeURIComponent(camera.username);
    const pass = camera.password ? `:${mask ? '••••••' : encodeURIComponent(camera.password)}` : '';
    auth = `${user}${pass}@`;
  }
  return `rtsp://${auth}${host}:${camera.port}${camera.path}`;
}

/** Camera record without secrets, safe to send to browsers. */
export function toPublic(camera) {
  const { password, ...rest } = camera;
  return { ...rest, hasPassword: Boolean(password), url: buildRtspUrl(camera, { mask: true }) };
}

export class CameraStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'cameras.json');
    this.cameras = [];
    this.writeQueue = Promise.resolve();
  }

  async load() {
    try {
      const raw = await fs.readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      this.cameras = Array.isArray(parsed.cameras) ? parsed.cameras : [];
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      this.cameras = [];
    }
    return this.cameras;
  }

  list() {
    return this.cameras;
  }

  get(id) {
    const camera = this.cameras.find((c) => c.id === id);
    if (!camera) throw new NotFoundError();
    return camera;
  }

  async create(input) {
    const camera = {
      id: crypto.randomUUID(),
      ...normalize(input),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.cameras.push(camera);
    await this.persist();
    return camera;
  }

  async update(id, input) {
    const index = this.cameras.findIndex((c) => c.id === id);
    if (index === -1) throw new NotFoundError();
    const current = this.cameras[index];
    const updated = { ...current, ...normalize(input, current), updatedAt: new Date().toISOString() };
    this.cameras[index] = updated;
    await this.persist();
    return updated;
  }

  async remove(id) {
    const index = this.cameras.findIndex((c) => c.id === id);
    if (index === -1) throw new NotFoundError();
    const [removed] = this.cameras.splice(index, 1);
    await this.persist();
    return removed;
  }

  async reorder(ids) {
    if (!Array.isArray(ids)) throw new ValidationError('Order must be a list of camera IDs.', 'ids');
    const byId = new Map(this.cameras.map((c) => [c.id, c]));
    const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
    const rest = this.cameras.filter((c) => !ids.includes(c.id));
    this.cameras = [...ordered, ...rest];
    await this.persist();
  }

  /** Writes are serialized and atomic (write temp file, then rename). */
  persist() {
    const snapshot = JSON.stringify({ version: 1, cameras: this.cameras }, null, 2);
    this.writeQueue = this.writeQueue
      .catch(() => {})
      .then(async () => {
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.${process.pid}.tmp`;
        await fs.writeFile(tmp, snapshot, 'utf8');
        await fs.rename(tmp, this.file);
      });
    return this.writeQueue;
  }
}
