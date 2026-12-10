import { PersonDetector } from './personDetector.js';
import { FireDetector } from './fireDetector.js';

const PERSON_INPUT_WIDTH = 640;
const FIRE_INPUT_WIDTH = 192;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs person and fire analysis on the latest frame of each camera, round-robin,
 * honouring the configured per-camera analysis rate.
 */
export class DetectionEngine {
  constructor({ frames, getCameras, getSettings, onResult, onStateChange }) {
    this.frames = frames;
    this.getCameras = getCameras;
    this.getSettings = getSettings;
    this.onResult = onResult;
    this.onStateChange = onStateChange;

    this.person = new PersonDetector();
    this.fire = new FireDetector();
    this.lastSeq = new Map();
    this.lastRun = new Map();
    this.cursor = 0;

    this.personCanvas = document.createElement('canvas');
    this.personCtx = this.personCanvas.getContext('2d');
    this.fireCanvas = document.createElement('canvas');
    this.fireCtx = this.fireCanvas.getContext('2d', { willReadFrequently: true });
  }

  async start() {
    this.onStateChange({ state: 'loading', text: 'Loading detection model' });
    this.loop();
    try {
      await this.person.load();
      this.onStateChange({
        state: 'ready',
        text: 'Analytics active',
        title: `Person model: COCO-SSD (${this.person.source === 'local' ? 'local' : 'CDN'}), backend: ${this.person.backend}`,
      });
    } catch (err) {
      console.error('Person detector failed to load', err);
      this.onStateChange({
        state: 'error',
        text: 'Person detection unavailable',
        title: `${err.message || err}. Fire detection remains active. Run "npm run fetch-model" for offline use.`,
      });
    }
  }

  forget(id) {
    this.lastSeq.delete(id);
    this.lastRun.delete(id);
    this.fire.reset(id);
  }

  nextCamera() {
    const cameras = this.getCameras();
    if (!cameras.length) return null;
    const intervalMs = 1000 / this.getSettings().analysisRate;
    const now = performance.now();

    for (let i = 0; i < cameras.length; i++) {
      const camera = cameras[(this.cursor + i) % cameras.length];
      if (!camera.enabled || !(camera.detectPerson || camera.detectFire)) continue;
      const frame = this.frames.get(camera.id);
      if (!frame?.bitmap || frame.seq === this.lastSeq.get(camera.id)) continue;
      if (now - (this.lastRun.get(camera.id) ?? 0) < intervalMs) continue;
      this.cursor = (this.cursor + i + 1) % cameras.length;
      return { camera, frame };
    }
    return null;
  }

  async loop() {
    for (;;) {
      const job = this.nextCamera();
      if (!job) {
        await sleep(40);
        continue;
      }
      try {
        await this.analyze(job.camera, job.frame);
      } catch (err) {
        console.warn(`Analysis failed for ${job.camera.name}`, err);
      }
      await sleep(0);
    }
  }

  async analyze(camera, frame) {
    const settings = this.getSettings();
    const { bitmap } = frame;
    this.lastSeq.set(camera.id, frame.seq);
    this.lastRun.set(camera.id, performance.now());
    const aspect = bitmap.height / bitmap.width;

    // Both canvases are filled synchronously, so the bitmap may be replaced afterwards.
    let fires = [];
    if (camera.detectFire) {
      const fw = FIRE_INPUT_WIDTH;
      const fh = Math.round(fw * aspect);
      if (this.fireCanvas.width !== fw || this.fireCanvas.height !== fh) {
        this.fireCanvas.width = fw;
        this.fireCanvas.height = fh;
      }
      this.fireCtx.drawImage(bitmap, 0, 0, fw, fh);
      fires = this.fire.analyze(camera.id, this.fireCtx.getImageData(0, 0, fw, fh), settings.fireSensitivity);
    }

    let persons = [];
    if (camera.detectPerson && this.person.ready) {
      const pw = Math.min(PERSON_INPUT_WIDTH, bitmap.width);
      const ph = Math.round(pw * aspect);
      if (this.personCanvas.width !== pw || this.personCanvas.height !== ph) {
        this.personCanvas.width = pw;
        this.personCanvas.height = ph;
      }
      this.personCtx.drawImage(bitmap, 0, 0, pw, ph);
      persons = await this.person.detect(this.personCanvas, settings.personThreshold / 100);
    }

    this.onResult(camera.id, { persons, fires, at: performance.now() });
  }
}
