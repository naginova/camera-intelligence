/**
 * Fire detection based on colour and temporal behaviour.
 *
 * 1. Colour: each pixel is tested with RGB and YCbCr flame rules (bright, red-dominant,
 *    R >= G > B, Cr > Cb, Y > Cb).
 * 2. Flicker: flames change shape constantly, so a cell only counts when its flame mask
 *    changes between frames. Static red/orange objects (signs, lamps, clothing) are rejected.
 * 3. Persistence: a cell must qualify over several consecutive analyses before it is reported.
 * Qualifying cells are merged into connected regions and returned as bounding boxes.
 *
 * This is a vision heuristic, not a certified fire/smoke detector. It complements — and
 * never replaces — a certified fire alarm system.
 */

const GRID_X = 24;
const GRID_Y = 14;

export const FIRE_PROFILES = {
  low: { ratio: 0.16, flicker: 0.03, persist: 4 },
  medium: { ratio: 0.09, flicker: 0.018, persist: 3 },
  high: { ratio: 0.05, flicker: 0.01, persist: 2 },
};

function isFlamePixel(r, g, b) {
  if (r < 175 || r < g || g <= b || r - b < 70) return false;
  // Near-white highlights (lamps, sky, reflections) are excluded.
  if (g > 235 && b > 200) return false;
  const y = 0.299 * r + 0.587 * g + 0.114 * b;
  const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
  const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
  return y > cb && cr > cb && cr - cb > 40;
}

export class FireDetector {
  constructor() {
    this.states = new Map();
  }

  reset(id) {
    this.states.delete(id);
  }

  state(id, width, height) {
    let s = this.states.get(id);
    if (!s || s.width !== width || s.height !== height) {
      const cells = GRID_X * GRID_Y;
      s = {
        width,
        height,
        prevMask: new Uint8Array(width * height),
        hasPrev: false,
        flicker: new Float32Array(cells),
        streak: new Uint8Array(cells),
      };
      this.states.set(id, s);
    }
    return s;
  }

  /**
   * @param {string} id camera id
   * @param {ImageData} image downscaled frame
   * @param {'low'|'medium'|'high'} sensitivity
   * @returns {{x:number,y:number,w:number,h:number,score:number}[]} normalized boxes
   */
  analyze(id, image, sensitivity = 'medium') {
    const profile = FIRE_PROFILES[sensitivity] || FIRE_PROFILES.medium;
    const { width, height, data } = image;
    const s = this.state(id, width, height);
    const cellCount = GRID_X * GRID_Y;
    const firePixels = new Uint32Array(cellCount);
    const changedPixels = new Uint32Array(cellCount);
    const cellPixels = new Uint32Array(cellCount);
    const mask = new Uint8Array(width * height);

    for (let y = 0; y < height; y++) {
      const cy = ((y * GRID_Y) / height) | 0;
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        const i = p * 4;
        const cell = cy * GRID_X + (((x * GRID_X) / width) | 0);
        const flame = isFlamePixel(data[i], data[i + 1], data[i + 2]) ? 1 : 0;
        mask[p] = flame;
        cellPixels[cell]++;
        firePixels[cell] += flame;
        if (s.hasPrev && flame !== s.prevMask[p]) changedPixels[cell]++;
      }
    }

    const confirmed = new Uint8Array(cellCount);
    const ratios = new Float32Array(cellCount);
    for (let c = 0; c < cellCount; c++) {
      const total = cellPixels[c] || 1;
      const ratio = firePixels[c] / total;
      const change = changedPixels[c] / total;
      ratios[c] = ratio;
      s.flicker[c] = s.flicker[c] * 0.6 + change * 0.4;

      const candidate = s.hasPrev && ratio >= profile.ratio && s.flicker[c] >= profile.flicker;
      s.streak[c] = candidate ? Math.min(s.streak[c] + 1, 255) : Math.max(s.streak[c] - 2, 0);
      if (s.streak[c] >= profile.persist && ratio >= profile.ratio * 0.5) confirmed[c] = 1;
    }

    s.prevMask = mask;
    s.hasPrev = true;
    return this.regions(confirmed, ratios);
  }

  /** Groups adjacent confirmed cells (8-connectivity) into bounding boxes. */
  regions(confirmed, ratios) {
    const seen = new Uint8Array(confirmed.length);
    const boxes = [];
    for (let start = 0; start < confirmed.length; start++) {
      if (!confirmed[start] || seen[start]) continue;
      let minX = GRID_X, minY = GRID_Y, maxX = -1, maxY = -1, sum = 0, count = 0;
      const stack = [start];
      seen[start] = 1;
      while (stack.length) {
        const c = stack.pop();
        const cx = c % GRID_X;
        const cy = (c / GRID_X) | 0;
        minX = Math.min(minX, cx); maxX = Math.max(maxX, cx);
        minY = Math.min(minY, cy); maxY = Math.max(maxY, cy);
        sum += ratios[c];
        count++;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = cx + dx, ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= GRID_X || ny >= GRID_Y) continue;
            const n = ny * GRID_X + nx;
            if (confirmed[n] && !seen[n]) {
              seen[n] = 1;
              stack.push(n);
            }
          }
        }
      }
      const avg = sum / count;
      boxes.push({
        x: minX / GRID_X,
        y: minY / GRID_Y,
        w: (maxX - minX + 1) / GRID_X,
        h: (maxY - minY + 1) / GRID_Y,
        score: Math.min(0.99, 0.55 + avg * 0.8 + Math.min(count, 10) * 0.015),
      });
    }
    return boxes;
  }
}
