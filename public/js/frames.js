/**
 * Decodes incoming JPEG frames into ImageBitmaps and keeps only the latest per camera.
 * While a decode is in flight, newer frames replace the pending one (frames are dropped,
 * never queued), so a slow machine stays real-time instead of falling behind.
 */
export class FrameStore {
  constructor(onFrame) {
    this.onFrame = onFrame;
    this.entries = new Map();
  }

  entry(id) {
    let entry = this.entries.get(id);
    if (!entry) {
      entry = { bitmap: null, seq: 0, decoding: false, pending: null, updatedAt: 0, width: 0, height: 0 };
      this.entries.set(id, entry);
    }
    return entry;
  }

  push(id, blob) {
    const entry = this.entry(id);
    if (entry.decoding) {
      entry.pending = blob;
      return;
    }
    this.decode(id, entry, blob);
  }

  async decode(id, entry, blob) {
    entry.decoding = true;
    try {
      const bitmap = await createImageBitmap(blob);
      if (this.entries.get(id) !== entry) {
        bitmap.close();
        return;
      }
      entry.bitmap?.close();
      entry.bitmap = bitmap;
      entry.width = bitmap.width;
      entry.height = bitmap.height;
      entry.seq += 1;
      entry.updatedAt = performance.now();
      this.onFrame(id, entry);
    } catch {
      // Corrupt or partial frame: skip it.
    } finally {
      entry.decoding = false;
      if (entry.pending && this.entries.get(id) === entry) {
        const next = entry.pending;
        entry.pending = null;
        this.decode(id, entry, next);
      }
    }
  }

  get(id) {
    return this.entries.get(id);
  }

  delete(id) {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.bitmap?.close();
    this.entries.delete(id);
  }
}
