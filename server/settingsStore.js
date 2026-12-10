import fs from 'node:fs/promises';
import path from 'node:path';
import { ValidationError } from './cameraStore.js';

export const DEFAULT_SETTINGS = {
  recording: {
    mode: 'auto', // 'auto' = record on detection, 'manual' = operator-started only
    durationMinutes: 5,
    triggerPerson: true,
    triggerFire: true,
    retentionDays: 30, // 0 = keep forever
  },
};

function intInRange(value, field, label, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ValidationError(`${label} must be a whole number between ${min} and ${max}.`, field);
  }
  return n;
}

function normalizeRecording(input = {}, current) {
  const merged = { ...current, ...input };
  if (!['auto', 'manual'].includes(merged.mode)) {
    throw new ValidationError('Recording mode must be Automatic or Manual.', 'mode');
  }
  return {
    mode: merged.mode,
    durationMinutes: intInRange(merged.durationMinutes, 'durationMinutes', 'Recording duration', 1, 60),
    triggerPerson: Boolean(merged.triggerPerson),
    triggerFire: Boolean(merged.triggerFire),
    retentionDays: intInRange(merged.retentionDays, 'retentionDays', 'Retention period', 0, 3650),
  };
}

/** Server-side settings shared by every console (persisted to settings.json). */
export class SettingsStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'settings.json');
    this.settings = structuredClone(DEFAULT_SETTINGS);
  }

  async load() {
    try {
      const saved = JSON.parse(await fs.readFile(this.file, 'utf8'));
      this.settings = {
        recording: normalizeRecording(saved.recording, DEFAULT_SETTINGS.recording),
      };
    } catch (err) {
      if (err.code !== 'ENOENT' && !(err instanceof SyntaxError) && !(err instanceof ValidationError)) throw err;
    }
    return this.settings;
  }

  get() {
    return this.settings;
  }

  async update(input = {}) {
    const next = {
      recording: normalizeRecording(input.recording, this.settings.recording),
    };
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(next, null, 2), 'utf8');
    await fs.rename(tmp, this.file);
    this.settings = next;
    return next;
  }
}
