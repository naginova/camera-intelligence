const LOCAL_MODEL_URL = '/models/coco-ssd/model.json';

/**
 * Person detection using the COCO-SSD object detector (TensorFlow.js, WebGL accelerated).
 * Loads a locally hosted model when available (npm run fetch-model), otherwise the public CDN.
 */
export class PersonDetector {
  constructor() {
    this.model = null;
    this.backend = '';
    this.source = '';
  }

  get ready() {
    return this.model !== null;
  }

  async load() {
    const { tf, cocoSsd } = window;
    if (!tf || !cocoSsd) throw new Error('Detection libraries could not be loaded.');

    try {
      await tf.setBackend('webgl');
    } catch {
      /* fall back to the default backend */
    }
    await tf.ready();
    this.backend = tf.getBackend();

    let modelUrl;
    try {
      const res = await fetch(LOCAL_MODEL_URL, { method: 'HEAD' });
      if (res.ok) modelUrl = LOCAL_MODEL_URL;
    } catch {
      /* use CDN */
    }
    this.source = modelUrl ? 'local' : 'cdn';
    this.model = await cocoSsd.load({ base: 'lite_mobilenet_v2', modelUrl });
  }

  /** Returns person boxes normalized to 0..1 relative to the input canvas. */
  async detect(canvas, minScore) {
    if (!this.model) return [];
    const predictions = await this.model.detect(canvas, 20, minScore);
    const { width, height } = canvas;
    return predictions
      .filter((p) => p.class === 'person')
      .map((p) => ({
        x: p.bbox[0] / width,
        y: p.bbox[1] / height,
        w: p.bbox[2] / width,
        h: p.bbox[3] / height,
        score: p.score,
      }));
  }
}
