/** Synthesized alarm tones (Web Audio) — no audio files required. */
export class Alarm {
  constructor() {
    this.ctx = null;
    this.volume = 0.7;
    this.muted = false;
    this.onBlockedChange = () => {};
  }

  context() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();
      this.ctx.addEventListener('statechange', () => this.onBlockedChange(this.blocked));
    }
    return this.ctx;
  }

  get blocked() {
    return this.context().state !== 'running';
  }

  unlock() {
    const ctx = this.context();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  }

  tone(freq, start, duration, type, peak) {
    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, start);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(peak, start + 0.015);
    gain.gain.setValueAtTime(peak, start + duration - 0.03);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    osc.connect(gain).connect(ctx.destination);
    osc.start(start);
    osc.stop(start + duration + 0.02);
  }

  /** @param {'fire'|'person'} kind */
  play(kind, { force = false } = {}) {
    if ((this.muted && !force) || this.volume <= 0) return;
    const ctx = this.context();
    if (ctx.state !== 'running') return;
    const t = ctx.currentTime + 0.02;
    const peak = 0.25 * this.volume;

    if (kind === 'fire') {
      // Urgent alternating two-tone siren.
      for (let i = 0; i < 6; i++) this.tone(i % 2 ? 660 : 960, t + i * 0.2, 0.18, 'sawtooth', peak * 0.6);
    } else {
      // Three-pulse intrusion chime.
      for (let i = 0; i < 3; i++) this.tone(1046, t + i * 0.26, 0.16, 'square', peak * 0.45);
    }
  }
}
