import { escapeHtml, icon, stateText, formatTime } from './ui.js';

const COLORS = { person: '#f5a524', fire: '#ef4444' };
const RESULT_TTL_MS = 2500;

class Tile {
  constructor(id, grid) {
    this.id = id;
    this.grid = grid;
    this.el = document.createElement('div');
    this.el.className = 'tile';
    this.el.dataset.id = id;
    this.el.tabIndex = 0;
    this.el.innerHTML = `
      <canvas></canvas>
      <div class="tile-placeholder"></div>
      <div class="tile-header">
        <span class="status-dot"></span>
        <span class="tile-name"></span>
        <span class="tile-badges"></span>
        <span class="tile-rec" hidden><span class="rec-dot"></span><span class="tile-rec-time">REC</span></span>
        <span class="tile-fps"></span>
        <button class="tile-btn tile-record" type="button" title="Start recording">${icon('record')}</button>
        <button class="tile-btn tile-expand" type="button" title="Single view">${icon('expand')}</button>
      </div>
      <div class="tile-footer"><span class="tile-host"></span><span class="tile-time"></span></div>
      <div class="tile-alert">
        ${icon('alert')}
        <div><div class="tile-alert-text"></div><div class="tile-alert-sub"></div></div>
        <button class="btn btn-ack" type="button">Acknowledge</button>
        <span class="ack-label" hidden>Acknowledged</span>
      </div>`;
    this.canvas = this.el.querySelector('canvas');
    this.ctx = this.canvas.getContext('2d');
    this.refs = {
      placeholder: this.el.querySelector('.tile-placeholder'),
      dot: this.el.querySelector('.status-dot'),
      name: this.el.querySelector('.tile-name'),
      badges: this.el.querySelector('.tile-badges'),
      fps: this.el.querySelector('.tile-fps'),
      expand: this.el.querySelector('.tile-expand'),
      record: this.el.querySelector('.tile-record'),
      rec: this.el.querySelector('.tile-rec'),
      recTime: this.el.querySelector('.tile-rec-time'),
      host: this.el.querySelector('.tile-host'),
      time: this.el.querySelector('.tile-time'),
      alert: this.el.querySelector('.tile-alert'),
      alertText: this.el.querySelector('.tile-alert-text'),
      alertSub: this.el.querySelector('.tile-alert-sub'),
      ack: this.el.querySelector('.btn-ack'),
      ackLabel: this.el.querySelector('.ack-label'),
    };
    this.placeholderKey = '';

    this.el.addEventListener('click', () => grid.handlers.onSelect(id));
    this.el.addEventListener('dblclick', () => grid.handlers.onToggleFocus(id));
    this.el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') grid.handlers.onToggleFocus(id);
    });
    this.refs.expand.addEventListener('click', (e) => {
      e.stopPropagation();
      grid.handlers.onToggleFocus(id);
    });
    this.refs.record.addEventListener('click', (e) => {
      e.stopPropagation();
      grid.handlers.onToggleRecord(id);
    });
    this.refs.record.addEventListener('dblclick', (e) => e.stopPropagation());
    this.refs.ack.addEventListener('click', (e) => {
      e.stopPropagation();
      grid.handlers.onAcknowledge(id);
    });
    this.refs.alert.addEventListener('dblclick', (e) => e.stopPropagation());
  }

  update(camera, { activeTracks, isActive, isFocused, hasFrame, recording }) {
    const state = camera.enabled ? camera.status?.state || 'connecting' : 'disabled';
    this.refs.name.textContent = camera.name;
    this.refs.dot.dataset.state = state;
    this.refs.host.textContent = `${camera.host}:${camera.port}`;
    this.refs.fps.textContent = state === 'online' && camera.status?.fps ? `${camera.status.fps.toFixed(1)} fps` : '';
    if (this.focused !== isFocused) {
      this.focused = isFocused;
      this.refs.expand.innerHTML = icon(isFocused ? 'collapse' : 'expand');
      this.refs.expand.title = isFocused ? 'Return to grid' : 'Single view';
    }
    this.el.classList.toggle('active', isActive);

    // Recording indicator and button
    const isRecording = Boolean(recording);
    this.el.classList.toggle('recording', isRecording);
    this.refs.rec.hidden = !isRecording;
    if (isRecording) {
      const elapsed = Math.max(0, Math.floor((Date.now() - Date.parse(recording.startedAt)) / 1000));
      const mm = String(Math.floor(elapsed / 60)).padStart(2, '0');
      const ss = String(elapsed % 60).padStart(2, '0');
      this.refs.recTime.textContent = `REC ${mm}:${ss}`;
      this.refs.rec.title = `Recording (${recording.trigger === 'manual' ? 'manual' : `${recording.trigger} detected`})`;
    }
    if (this.recordingShown !== isRecording) {
      this.recordingShown = isRecording;
      this.refs.record.innerHTML = icon(isRecording ? 'stop' : 'record');
      this.refs.record.title = isRecording ? 'Stop recording' : 'Start recording';
    }
    this.refs.record.disabled = !camera.enabled;

    const firing = activeTracks.some((t) => t.type === 'fire');
    const personActive = activeTracks.some((t) => t.type === 'person');
    const badges = [];
    if (state === 'online') badges.push('<span class="badge badge-live">Live</span>');
    if (camera.detectPerson) badges.push(`<span class="badge badge-person ${personActive ? 'on' : ''}" title="Person detection enabled">${icon('person')}</span>`);
    if (camera.detectFire) badges.push(`<span class="badge badge-fire ${firing ? 'on' : ''}" title="Fire detection enabled">${icon('fire')}</span>`);
    const badgeHtml = badges.join('');
    if (badgeHtml !== this.badgeHtml) {
      this.refs.badges.innerHTML = badgeHtml;
      this.badgeHtml = badgeHtml;
    }

    // Alert banner
    const alerting = activeTracks.length > 0;
    const acknowledged = alerting && activeTracks.every((t) => t.acknowledged);
    this.el.classList.toggle('alerting', alerting);
    this.el.classList.toggle('acknowledged', acknowledged);
    if (alerting) {
      this.refs.alert.classList.toggle('person', !firing);
      this.refs.alertText.textContent = firing && personActive
        ? 'Fire and person detected'
        : firing ? 'Fire detected' : 'Person detected';
      const since = Math.min(...activeTracks.map((t) => t.startedAt));
      this.refs.alertSub.textContent = `Since ${formatTime(since)}`;
      this.refs.ack.hidden = acknowledged;
      this.refs.ackLabel.hidden = !acknowledged;
    }

    // Placeholder (no video)
    let key = '';
    if (state === 'disabled') key = 'disabled';
    else if (state === 'error') key = `error:${camera.status?.detail || ''}`;
    else if (state !== 'online' || !hasFrame) key = state === 'online' ? 'waiting' : state;
    if (key !== this.placeholderKey) {
      this.placeholderKey = key;
      this.refs.placeholder.hidden = !key;
      if (key === 'disabled') {
        this.refs.placeholder.innerHTML = `${icon('camera-off')}<div class="ph-title">Stream disabled</div><div class="ph-detail">Enable the stream in camera settings to resume monitoring.</div>`;
      } else if (key.startsWith('error')) {
        this.refs.placeholder.innerHTML = `${icon('camera-off')}<div class="ph-title">Camera offline</div><div class="ph-detail">${escapeHtml(camera.status?.detail || 'Stream unavailable.')} Retrying automatically.</div>`;
      } else if (key) {
        const title = key === 'waiting' ? 'Waiting for video' : `${stateText(state)}…`;
        this.refs.placeholder.innerHTML = `<div class="spinner"></div><div class="ph-title">${title}</div><div class="ph-detail">${escapeHtml(camera.url || '')}</div>`;
      }
    }
  }

  resize() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(this.el.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.el.clientHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      return true;
    }
    return false;
  }

  paint(frame, result) {
    const { ctx, canvas } = this;
    const dpr = window.devicePixelRatio || 1;
    ctx.fillStyle = '#05070a';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (!frame?.bitmap) return;

    const bmp = frame.bitmap;
    const scale = Math.min(canvas.width / bmp.width, canvas.height / bmp.height);
    const rect = { w: bmp.width * scale, h: bmp.height * scale };
    rect.x = (canvas.width - rect.w) / 2;
    rect.y = (canvas.height - rect.h) / 2;
    ctx.drawImage(bmp, rect.x, rect.y, rect.w, rect.h);
    this.refs.time.textContent = formatTime(Date.now());

    if (!result || performance.now() - result.at > RESULT_TTL_MS) return;
    drawDetections(ctx, rect, result, dpr);
  }
}

/** Draws fire and person regions onto a 2D context. `rect` is where the frame was drawn. */
export function drawDetections(ctx, rect, result, dpr = 1) {
  for (const box of result.fires) drawBox(ctx, box, rect, COLORS.fire, `FIRE ${Math.round(box.score * 100)}%`, dpr);
  for (const box of result.persons) drawBox(ctx, box, rect, COLORS.person, `PERSON ${Math.round(box.score * 100)}%`, dpr);
}

function drawBox(ctx, box, rect, color, label, dpr) {
  const x = rect.x + box.x * rect.w;
  const y = rect.y + box.y * rect.h;
  const w = box.w * rect.w;
  const h = box.h * rect.h;

  ctx.save();
  ctx.fillStyle = `${color}22`;
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5 * dpr;
  ctx.strokeRect(x, y, w, h);

  // Corner brackets
  const c = Math.min(w, h) * 0.22;
  ctx.lineWidth = 3.5 * dpr;
  ctx.lineCap = 'square';
  ctx.beginPath();
  ctx.moveTo(x, y + c); ctx.lineTo(x, y); ctx.lineTo(x + c, y);
  ctx.moveTo(x + w - c, y); ctx.lineTo(x + w, y); ctx.lineTo(x + w, y + c);
  ctx.moveTo(x + w, y + h - c); ctx.lineTo(x + w, y + h); ctx.lineTo(x + w - c, y + h);
  ctx.moveTo(x + c, y + h); ctx.lineTo(x, y + h); ctx.lineTo(x, y + h - c);
  ctx.stroke();

  // Label
  ctx.font = `700 ${11 * dpr}px "Segoe UI", system-ui, sans-serif`;
  const padX = 6 * dpr;
  const labelH = 18 * dpr;
  const labelW = ctx.measureText(label).width + padX * 2;
  const ly = y - labelH >= rect.y ? y - labelH : y;
  ctx.fillStyle = color;
  ctx.fillRect(x - 0.75 * dpr, ly, labelW, labelH);
  ctx.fillStyle = color === COLORS.person ? '#1a1205' : '#ffffff';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, x + padX, ly + labelH / 2 + 0.5 * dpr);
  ctx.restore();
}

/**
 * Responsive grid of camera tiles. Tiles are created lazily and reused across layout
 * changes; painting is batched per animation frame.
 */
export class VideoGrid {
  constructor(el, handlers) {
    this.el = el;
    this.handlers = handlers; // { onSelect, onToggleFocus, onAcknowledge, getFrame, getResult }
    this.tiles = new Map();
    this.visible = [];
    this.layout = 'auto';
    this.dirty = new Set();
    this.raf = 0;

    this.tileObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const tile = this.tiles.get(entry.target.dataset.id);
        if (tile?.resize()) this.requestPaint(tile.id);
      }
    });
    new ResizeObserver(() => this.applyLayout()).observe(el);
  }

  tile(id) {
    let tile = this.tiles.get(id);
    if (!tile) {
      tile = new Tile(id, this);
      this.tiles.set(id, tile);
      this.tileObserver.observe(tile.el);
    }
    return tile;
  }

  removeTile(id) {
    const tile = this.tiles.get(id);
    if (!tile) return;
    this.tileObserver.unobserve(tile.el);
    tile.el.remove();
    this.tiles.delete(id);
  }

  /** @param {string[]} ids visible camera ids in display order */
  show(ids, layout) {
    this.visible = ids;
    this.layout = layout;
    const wanted = new Set(ids);
    for (const [id, tile] of this.tiles) {
      if (!wanted.has(id) && tile.el.parentNode) tile.el.remove();
    }
    ids.forEach((id, index) => {
      const { el } = this.tile(id);
      if (this.el.children[index] !== el) this.el.insertBefore(el, this.el.children[index] ?? null);
    });
    this.applyLayout();
    ids.forEach((id) => this.requestPaint(id));
  }

  applyLayout() {
    const n = this.visible.length;
    if (!n) return;
    const gap = parseFloat(getComputedStyle(this.el).rowGap) || 8;
    const W = this.el.clientWidth;
    const H = this.el.clientHeight;

    let cols;
    let rowsVisible;
    if (this.layout === 'auto' || n === 1) {
      // Pick the column count that maximizes the size of 16:9 video in each tile.
      let bestArea = -1;
      cols = 1;
      for (let c = 1; c <= n; c++) {
        const r = Math.ceil(n / c);
        const tw = (W - gap * (c - 1)) / c;
        const th = (H - gap * (r - 1)) / r;
        const vw = Math.min(tw, (th * 16) / 9);
        if (vw > bestArea) {
          bestArea = vw;
          cols = c;
        }
      }
      rowsVisible = Math.ceil(n / cols);
    } else {
      cols = Number(this.layout);
      rowsVisible = cols;
    }
    const rowHeight = Math.max(120, (H - gap * (rowsVisible - 1)) / rowsVisible);
    this.el.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    this.el.style.gridAutoRows = `${rowHeight}px`;
  }

  update(id, camera, info) {
    if (!this.tiles.has(id)) return;
    this.tiles.get(id).update(camera, info);
  }

  requestPaint(id) {
    if (!this.visible.includes(id)) return;
    this.dirty.add(id);
    if (!this.raf) {
      this.raf = requestAnimationFrame(() => {
        this.raf = 0;
        for (const dirtyId of this.dirty) {
          const tile = this.tiles.get(dirtyId);
          if (tile?.el.isConnected) tile.paint(this.handlers.getFrame(dirtyId), this.handlers.getResult(dirtyId));
        }
        this.dirty.clear();
      });
    }
  }

  isVisible(id) {
    return this.visible.includes(id);
  }
}
