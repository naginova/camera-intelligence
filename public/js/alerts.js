export const ALERT_TYPES = ['fire', 'person'];

// Consecutive positive analyses required before an alert starts.
const CONFIRM_HITS = { person: 2, fire: 1 };

/**
 * Turns per-frame detections into alert episodes:
 * an episode starts after CONFIRM_HITS positive analyses and ends once nothing
 * has been detected for the configured hold time.
 */
export class AlertTracker {
  constructor({ getHoldMs, onStart, onEnd }) {
    this.getHoldMs = getHoldMs;
    this.onStart = onStart;
    this.onEnd = onEnd;
    this.tracks = new Map(); // `${cameraId}:${type}` -> track
  }

  track(cameraId, type) {
    const key = `${cameraId}:${type}`;
    let track = this.tracks.get(key);
    if (!track) {
      track = { cameraId, type, hits: 0, active: false, acknowledged: false, startedAt: 0, lastSeen: 0, peak: 0, eventId: null };
      this.tracks.set(key, track);
    }
    return track;
  }

  ingest(cameraId, type, detections, now = Date.now()) {
    const track = this.track(cameraId, type);
    if (!detections.length) {
      if (!track.active) track.hits = 0;
      return;
    }
    const best = Math.max(...detections.map((d) => d.score));
    track.hits += 1;
    track.lastSeen = now;
    if (track.active) {
      track.peak = Math.max(track.peak, best);
      return;
    }
    if (track.hits >= CONFIRM_HITS[type]) {
      Object.assign(track, { active: true, acknowledged: false, startedAt: now, peak: best });
      this.onStart(track);
    }
  }

  /** Ends episodes whose hold time has elapsed. Returns true if anything changed. */
  tick(now = Date.now()) {
    const holdMs = this.getHoldMs();
    let changed = false;
    for (const track of this.tracks.values()) {
      if (track.active && now - track.lastSeen > holdMs) {
        track.active = false;
        track.hits = 0;
        changed = true;
        this.onEnd(track);
      }
    }
    return changed;
  }

  active(cameraId) {
    return ALERT_TYPES.map((type) => this.tracks.get(`${cameraId}:${type}`)).filter((t) => t?.active);
  }

  isAlerting(cameraId) {
    return this.active(cameraId).length > 0;
  }

  /** Active, unacknowledged tracks across all cameras. */
  pending() {
    return [...this.tracks.values()].filter((t) => t.active && !t.acknowledged);
  }

  acknowledge(cameraId) {
    let changed = false;
    for (const track of this.tracks.values()) {
      if (track.active && !track.acknowledged && (cameraId === undefined || track.cameraId === cameraId)) {
        track.acknowledged = true;
        changed = true;
      }
    }
    return changed;
  }

  forget(cameraId) {
    for (const type of ALERT_TYPES) {
      const track = this.tracks.get(`${cameraId}:${type}`);
      if (track?.active) this.onEnd(track);
      this.tracks.delete(`${cameraId}:${type}`);
    }
  }
}
