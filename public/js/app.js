import { api } from './api.js';
import { LiveConnection } from './live.js';
import { FrameStore } from './frames.js';
import { DetectionEngine } from './detection/engine.js';
import { AlertTracker } from './alerts.js';
import { Alarm } from './alarm.js';
import { VideoGrid, drawDetections } from './grid.js';
import { escapeHtml, icon, formatTime, formatDuration, stateText, toast, confirmDialog, initDialogs } from './ui.js';

// ---------------------------------------------------------------------------
// Persistent preferences
// ---------------------------------------------------------------------------
const SETTINGS_KEY = 'ci.settings.v1';
const VIEW_KEY = 'ci.view.v1';
const MAX_EVENTS = 200;

const DEFAULT_SETTINGS = {
  personThreshold: 60,
  fireSensitivity: 'medium',
  analysisRate: 3,
  holdSeconds: 8,
  volume: 70,
  repeatAlarm: true,
  muted: false,
};

function loadJson(key, fallback) {
  try {
    return { ...fallback, ...JSON.parse(localStorage.getItem(key) || '{}') };
  } catch {
    return { ...fallback };
  }
}

const settings = loadJson(SETTINGS_KEY, DEFAULT_SETTINGS);
const savedView = loadJson(VIEW_KEY, { selected: [], known: [], layout: 'auto', filterAlerting: false });

const state = {
  cameras: [], // ordered, as delivered by the server
  selected: new Set(savedView.selected),
  known: new Set(savedView.known),
  layout: savedView.layout,
  filterAlerting: savedView.filterAlerting,
  focusedId: null,
  activeId: null,
  search: '',
  results: new Map(),
  events: [],
  recordings: [], // newest first, from the server
  serverSettings: {
    recording: { mode: 'auto', durationMinutes: 5, triggerPerson: true, triggerFire: true, retentionDays: 30 },
  },
};

const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
const saveView = () => localStorage.setItem(VIEW_KEY, JSON.stringify({
  selected: [...state.selected],
  known: [...state.known],
  layout: state.layout,
  filterAlerting: state.filterAlerting,
}));

const cameraById = (id) => state.cameras.find((c) => c.id === id);

// ---------------------------------------------------------------------------
// Core services
// ---------------------------------------------------------------------------
const $ = (sel) => document.querySelector(sel);
const els = {
  grid: $('#grid'),
  empty: $('#emptyState'),
  deviceList: $('#deviceList'),
  deviceCount: $('#deviceCount'),
  deviceSearch: $('#deviceSearch'),
  chkAll: $('#chkAll'),
  chkAlerting: $('#chkAlerting'),
  countAll: $('#countAll'),
  countAlerting: $('#countAlerting'),
  layoutSelect: $('#layoutSelect'),
  btnExitFocus: $('#btnExitFocus'),
  kpiTotal: $('#kpiTotal'),
  kpiOnline: $('#kpiOnline'),
  kpiAlerts: $('#kpiAlerts'),
  kpiAlertsBox: $('#kpiAlertsBox'),
  eventList: $('#eventList'),
  eventEmpty: $('#eventEmpty'),
  eventCount: $('#eventCount'),
  engineStatus: $('#engineStatus'),
  connectionStatus: $('#connectionStatus'),
  clock: $('#clock'),
  btnMute: $('#btnMute'),
  audioBanner: $('#audioBanner'),
};

const alarm = new Alarm();
alarm.volume = settings.volume / 100;
alarm.muted = settings.muted;

const frames = new FrameStore((id, entry) => {
  if (entry.seq === 1) updateTile(id);
  grid.requestPaint(id);
});

const grid = new VideoGrid(els.grid, {
  onSelect: (id) => setActive(id),
  onToggleFocus: (id) => toggleFocus(id),
  onAcknowledge: (id) => acknowledge(id),
  onToggleRecord: (id) => toggleRecording(id),
  getFrame: (id) => frames.get(id),
  getResult: (id) => state.results.get(id),
});

const alerts = new AlertTracker({
  getHoldMs: () => settings.holdSeconds * 1000,
  onStart: handleAlertStart,
  onEnd: handleAlertEnd,
});

const engine = new DetectionEngine({
  frames,
  getCameras: () => state.cameras,
  getSettings: () => settings,
  onResult: (id, result) => {
    state.results.set(id, result);
    alerts.ingest(id, 'person', result.persons);
    alerts.ingest(id, 'fire', result.fires);
    grid.requestPaint(id);
  },
  onStateChange: ({ state: s, text, title = '' }) => {
    els.engineStatus.dataset.state = s;
    els.engineStatus.querySelector('.engine-text').textContent = text;
    els.engineStatus.title = title;
  },
});

const live = new LiveConnection({
  onMessage: handleServerMessage,
  onFrame: (id, blob) => {
    const camera = cameraById(id);
    if (!camera) return;
    // Decode only what is displayed or analysed.
    if (grid.isVisible(id) || camera.detectPerson || camera.detectFire) frames.push(id, blob);
  },
  onStateChange: (s) => {
    els.connectionStatus.dataset.state = s;
    els.connectionStatus.querySelector('.connection-text').textContent =
      s === 'online' ? 'Server connected' : s === 'offline' ? 'Server disconnected' : 'Connecting';
  },
});

// ---------------------------------------------------------------------------
// Server data
// ---------------------------------------------------------------------------
function handleServerMessage(message) {
  if (message.type === 'cameras') {
    setCameras(message.cameras);
  } else if (message.type === 'settings') {
    state.serverSettings = message.settings;
    renderRecordingState();
  } else if (message.type === 'recordings') {
    state.recordings = message.recordings;
    renderRecordingState();
  } else if (message.type === 'recording') {
    const previous = state.recordings.find((r) => r.id === message.recording.id);
    upsertRecording(message.recording);
    if (previous?.status === 'recording' && message.recording.status === 'failed') {
      toast(`Recording failed for "${message.recording.cameraName}": ${message.recording.error}`, 'error', 6000);
    }
    renderRecordingState();
  } else if (message.type === 'recordingRemoved') {
    state.recordings = state.recordings.filter((r) => r.id !== message.id);
    renderRecordingState();
  } else if (message.type === 'status') {
    const camera = cameraById(message.id);
    if (!camera) return;
    const previous = camera.status;
    camera.status = message.status;
    // FPS-only updates are frequent; avoid rebuilding the device list for them.
    if (previous?.state !== message.status.state || previous?.detail !== message.status.detail) {
      renderKpis();
      renderDevices();
    }
    updateTile(camera.id);
  }
}

function setCameras(list) {
  const nextIds = new Set(list.map((c) => c.id));
  for (const camera of state.cameras) {
    if (!nextIds.has(camera.id)) forgetCamera(camera.id);
  }
  for (const camera of list) {
    const previous = cameraById(camera.id);
    if (previous && (previous.detectFire !== camera.detectFire || previous.detectPerson !== camera.detectPerson)) {
      engine.forget(camera.id);
      state.results.delete(camera.id);
    }
    if (!state.known.has(camera.id)) {
      state.known.add(camera.id);
      state.selected.add(camera.id); // newly added cameras appear in the live view
    }
  }
  state.cameras = list;
  for (const id of [...state.selected]) if (!nextIds.has(id)) state.selected.delete(id);
  for (const id of [...state.known]) if (!nextIds.has(id)) state.known.delete(id);
  if (state.focusedId && !nextIds.has(state.focusedId)) state.focusedId = null;
  saveView();
  renderAll();
}

function forgetCamera(id) {
  frames.delete(id);
  engine.forget(id);
  alerts.forget(id);
  state.results.delete(id);
  grid.removeTile(id);
}

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------
function snapshot(cameraId) {
  const frame = frames.get(cameraId);
  if (!frame?.bitmap) return '';
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = Math.round((320 * frame.height) / frame.width);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(frame.bitmap, 0, 0, canvas.width, canvas.height);
  const result = state.results.get(cameraId);
  if (result) drawDetections(ctx, { x: 0, y: 0, w: canvas.width, h: canvas.height }, result, 0.8);
  return canvas.toDataURL('image/jpeg', 0.75);
}

let lastAlarmAt = 0;

function handleAlertStart(track) {
  const camera = cameraById(track.cameraId);
  const event = {
    id: crypto.randomUUID(),
    cameraId: track.cameraId,
    cameraName: camera?.name ?? 'Unknown camera',
    type: track.type,
    startedAt: track.startedAt,
    endedAt: null,
    peak: track.peak,
    acknowledged: false,
    snapshot: snapshot(track.cameraId),
  };
  track.eventId = event.id;
  state.events.unshift(event);
  if (state.events.length > MAX_EVENTS) state.events.length = MAX_EVENTS;

  alarm.play(track.type);
  lastAlarmAt = Date.now();
  notifyDesktop(event);
  renderAlertState();
  autoRecord(track.cameraId, track.type, event);
}

function handleAlertEnd(track) {
  const event = state.events.find((e) => e.id === track.eventId);
  if (event) {
    event.endedAt = Date.now();
    event.peak = track.peak;
  }
  renderAlertState();
}

function acknowledge(cameraId) {
  if (!alerts.acknowledge(cameraId)) return;
  for (const track of alerts.tracks.values()) {
    if (track.acknowledged) {
      const event = state.events.find((e) => e.id === track.eventId);
      if (event) event.acknowledged = true;
    }
  }
  renderAlertState();
}

function notifyDesktop(event) {
  if (!document.hidden || !('Notification' in window) || Notification.permission !== 'granted') return;
  const title = event.type === 'fire' ? 'Fire detected' : 'Person detected';
  new Notification(title, { body: `${event.cameraName} — ${formatTime(event.startedAt)}`, tag: event.id });
}

/** Repeats the alarm while unacknowledged alerts remain (if enabled). */
function alarmTick() {
  if (!settings.repeatAlarm) return;
  const pending = alerts.pending();
  if (!pending.length || Date.now() - lastAlarmAt < 3000) return;
  alarm.play(pending.some((t) => t.type === 'fire') ? 'fire' : 'person');
  lastAlarmAt = Date.now();
}

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------
const AUTO_RETRY_MS = 15000;
const lastAutoAttempt = new Map(); // cameraId -> timestamp

function activeRecording(cameraId) {
  return state.recordings.find((r) => r.cameraId === cameraId && r.status === 'recording') || null;
}

function upsertRecording(recording) {
  const index = state.recordings.findIndex((r) => r.id === recording.id);
  if (index === -1) state.recordings.unshift(recording);
  else state.recordings[index] = recording;
  state.recordings.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

function autoRecordEnabled(trigger) {
  const rec = state.serverSettings.recording;
  return rec.mode === 'auto' && ((trigger === 'person' && rec.triggerPerson) || (trigger === 'fire' && rec.triggerFire));
}

/** Starts an automatic recording for a detection (the server ignores duplicates). */
async function autoRecord(cameraId, trigger, event) {
  if (!autoRecordEnabled(trigger)) return;
  const running = activeRecording(cameraId);
  if (running) {
    if (event && !event.recordingId) event.recordingId = running.id;
    return;
  }
  lastAutoAttempt.set(cameraId, Date.now());
  try {
    const result = await api.startRecording(cameraId, trigger);
    if (!result.recording) return;
    upsertRecording(result.recording);
    if (event && !event.recordingId) event.recordingId = result.recording.id;
    renderRecordingState();
  } catch (err) {
    console.warn('Automatic recording could not start', err);
  }
}

/** Keeps recording while an alert stays active beyond one clip. */
function autoRecordTick() {
  const now = Date.now();
  for (const track of alerts.tracks.values()) {
    if (!track.active || activeRecording(track.cameraId)) continue;
    if (now - (lastAutoAttempt.get(track.cameraId) ?? 0) < AUTO_RETRY_MS) continue;
    const event = state.events.find((e) => e.id === track.eventId);
    autoRecord(track.cameraId, track.type, event);
  }
}

async function toggleRecording(cameraId) {
  const camera = cameraById(cameraId);
  if (!camera) return;
  const running = activeRecording(cameraId);
  try {
    if (running) {
      toast(`Stopping recording on "${camera.name}"…`);
      await api.stopRecording(running.id);
      toast(`Recording saved for "${camera.name}".`, 'success');
    } else {
      const result = await api.startRecording(cameraId, 'manual');
      upsertRecording(result.recording);
      toast(result.alreadyRecording
        ? `"${camera.name}" is already recording.`
        : `Recording started on "${camera.name}" (${state.serverSettings.recording.durationMinutes} min).`, 'success');
    }
  } catch (err) {
    toast(err.message, 'error');
  }
  renderRecordingState();
}

function formatBytes(bytes) {
  if (!bytes) return '0 MB';
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${(bytes / 1073741824).toFixed(2)} GB`;
}

function formatDateTime(value) {
  return new Date(value).toLocaleString([], {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
}

function recordingTiming(rec) {
  if (rec.status === 'recording') {
    return `${formatDuration(Date.now() - Date.parse(rec.startedAt))} / ${formatDuration(rec.plannedDurationSec * 1000)}`;
  }
  return formatDuration(Date.parse(rec.endedAt || rec.startedAt) - Date.parse(rec.startedAt));
}

const TRIGGER_LABEL = { fire: 'Fire', person: 'Person', manual: 'Manual' };

function renderRecordings() {
  const list = state.recordings;
  const total = list.reduce((sum, r) => sum + (r.size || 0), 0);
  $('#recordingCount').textContent = list.length;
  $('#recSummary').textContent = list.length ? `${list.length} clip${list.length === 1 ? '' : 's'} · ${formatBytes(total)}` : '';
  $('#recordingEmpty').hidden = list.length > 0;

  $('#recordingList').innerHTML = list.map((r) => {
    const live = r.status === 'recording';
    const playable = r.status === 'completed' || r.status === 'interrupted';
    const statusTag = live
      ? '<span class="tag tag-live">Recording</span>'
      : r.status === 'failed' ? '<span class="tag tag-failed">Failed</span>'
        : r.status === 'interrupted' ? '<span class="tag">Interrupted</span>' : '';
    return `
      <li class="recording ${live ? 'is-recording' : ''}" data-id="${r.id}">
        <div class="recording-icon ${r.trigger}">${icon(r.trigger === 'manual' ? 'film' : r.trigger)}</div>
        <div class="recording-body">
          <div class="recording-title">
            <span>${escapeHtml(r.cameraName)}</span>
            <span class="tag tag-${r.trigger}">${TRIGGER_LABEL[r.trigger] || r.trigger}</span>
            ${statusTag}
          </div>
          <div class="recording-meta">${formatDateTime(r.startedAt)}</div>
          <div class="recording-meta" data-timing="${r.id}">${recordingTiming(r)}${r.size ? ` · ${formatBytes(r.size)}` : ''}</div>
          ${r.status === 'failed' && r.error ? `<div class="recording-error">${escapeHtml(r.error)}</div>` : ''}
          <div class="recording-actions">
            ${live ? `<button class="btn btn-danger" type="button" data-rec-action="stop">${icon('stop')}Stop</button>` : ''}
            ${playable ? `<button class="btn btn-secondary" type="button" data-rec-action="play">${icon('play')}Play</button>
              <a class="btn btn-secondary" href="/api/recordings/${encodeURIComponent(r.id)}/download">${icon('download')}Download</a>` : ''}
            ${live ? '' : `<button class="btn btn-ghost" type="button" data-rec-action="delete" title="Delete recording">${icon('trash')}Delete</button>`}
          </div>
        </div>
      </li>`;
  }).join('');
}

/** Updates elapsed times of running recordings without rebuilding the list. */
function updateLiveRecordingTimes() {
  for (const r of state.recordings) {
    if (r.status !== 'recording') continue;
    const el = document.querySelector(`[data-timing="${r.id}"]`);
    if (el) el.textContent = recordingTiming(r);
    updateTile(r.cameraId);
  }
}

function renderRecModeChip() {
  const chip = $('#recModeChip');
  const rec = state.serverSettings.recording;
  const live = state.recordings.filter((r) => r.status === 'recording').length;
  chip.dataset.mode = rec.mode;
  chip.classList.toggle('active-rec', live > 0);
  chip.querySelector('.rec-mode-text').textContent = rec.mode === 'auto'
    ? `Auto recording · ${rec.durationMinutes} min${live ? ` · ${live} active` : ''}`
    : `Manual recording${live ? ` · ${live} active` : ''}`;
  chip.title = rec.mode === 'auto'
    ? 'Cameras record automatically when a person or fire is detected. Click to change.'
    : 'Recording starts only when an operator presses Record on a camera. Click to change.';
}

function renderRecordingState() {
  renderRecordings();
  renderRecModeChip();
  renderEvents();
  updateAllTiles();
}

function openPlayer(rec) {
  const dialog = $('#playerDialog');
  const video = $('#playerVideo');
  $('#playerTitle').textContent = rec.cameraName;
  $('#playerMeta').textContent = `${TRIGGER_LABEL[rec.trigger]} · ${formatDateTime(rec.startedAt)} · ${recordingTiming(rec)} · ${formatBytes(rec.size)}`;
  $('#playerDownload').href = `/api/recordings/${encodeURIComponent(rec.id)}/download`;
  video.src = `/media/recordings/${encodeURIComponent(rec.file)}`;
  dialog.showModal();
  video.play().catch(() => {});
}

$('#playerDialog').addEventListener('close', () => {
  const video = $('#playerVideo');
  video.pause();
  video.removeAttribute('src');
  video.load();
});

$('#recordingList').addEventListener('click', async (event) => {
  const btn = event.target.closest('[data-rec-action]');
  if (!btn) return;
  const rec = state.recordings.find((r) => r.id === btn.closest('.recording').dataset.id);
  if (!rec) return;
  const action = btn.dataset.recAction;
  try {
    if (action === 'play') {
      openPlayer(rec);
    } else if (action === 'stop') {
      btn.disabled = true;
      await api.stopRecording(rec.id);
      toast('Recording stopped and saved.', 'success');
    } else if (action === 'delete') {
      const ok = await confirmDialog({
        title: 'Delete recording',
        text: `Permanently delete the recording from "${rec.cameraName}" (${formatDateTime(rec.startedAt)})? This cannot be undone.`,
        confirmLabel: 'Delete Recording',
      });
      if (!ok) return;
      await api.deleteRecording(rec.id);
      state.recordings = state.recordings.filter((r) => r.id !== rec.id);
      renderRecordingState();
      toast('Recording deleted.', 'success');
    }
  } catch (err) {
    toast(err.message, 'error');
  }
});

function showPanelTab(name) {
  document.querySelectorAll('.panel-tab').forEach((tab) => {
    const on = tab.dataset.tab === name;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-selected', String(on));
  });
  document.querySelectorAll('.tab-pane').forEach((pane) => {
    pane.hidden = pane.dataset.pane !== name;
  });
}
document.querySelector('.panel-tabs').addEventListener('click', (event) => {
  const tab = event.target.closest('.panel-tab');
  if (tab) showPanelTab(tab.dataset.tab);
});

// ---------------------------------------------------------------------------
// View logic
// ---------------------------------------------------------------------------
function alertingCameras() {
  return state.cameras.filter((c) => alerts.isAlerting(c.id));
}

function visibleCameraIds() {
  if (state.focusedId) return [state.focusedId];
  if (state.filterAlerting) return alertingCameras().map((c) => c.id);
  return state.cameras.filter((c) => state.selected.has(c.id)).map((c) => c.id);
}

function setActive(id) {
  state.activeId = id;
  renderDevices();
  updateAllTiles();
}

function toggleFocus(id) {
  state.focusedId = state.focusedId === id ? null : id;
  state.activeId = id;
  renderAll();
}

function renderAll() {
  renderKpis();
  renderFilters();
  renderDevices();
  renderGrid();
  renderEvents();
}

function renderAlertState() {
  renderKpis();
  renderFilters();
  renderDevices();
  renderEvents();
  if (state.filterAlerting && !state.focusedId) renderGrid();
  else updateAllTiles();
}

function renderKpis() {
  const online = state.cameras.filter((c) => c.status?.state === 'online').length;
  const alerting = alertingCameras().length;
  els.kpiTotal.textContent = state.cameras.length;
  els.kpiOnline.textContent = `${online}/${state.cameras.length}`;
  els.kpiAlerts.textContent = alerting;
  els.kpiAlertsBox.classList.toggle('has-alerts', alerting > 0);
  document.title = alerting
    ? `(${alerting}) ALERT — Camera Intelligence`
    : 'Camera Intelligence — Monitoring Console';
}

function renderFilters() {
  const total = state.cameras.length;
  const selected = state.cameras.filter((c) => state.selected.has(c.id)).length;
  const alerting = alertingCameras().length;

  els.countAll.textContent = total;
  els.countAlerting.textContent = alerting;
  els.countAlerting.classList.toggle('has-alerts', alerting > 0);

  els.chkAll.checked = !state.filterAlerting && total > 0 && selected === total;
  els.chkAll.indeterminate = !state.filterAlerting && selected > 0 && selected < total;
  els.chkAlerting.checked = state.filterAlerting;

  els.layoutSelect.querySelectorAll('button').forEach((btn) => {
    const on = btn.dataset.layout === state.layout;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-checked', String(on));
  });
  els.btnExitFocus.hidden = !state.focusedId;
}

function renderDevices() {
  const query = state.search.toLowerCase();
  const list = state.cameras.filter((c) =>
    !query || c.name.toLowerCase().includes(query) || c.host.toLowerCase().includes(query));
  els.deviceCount.textContent = state.cameras.length;

  if (!state.cameras.length) {
    els.deviceList.innerHTML = '<li class="device-empty">No devices yet. Use <strong>Add Camera</strong> to connect an RTSP camera.</li>';
    return;
  }
  if (!list.length) {
    els.deviceList.innerHTML = '<li class="device-empty">No devices match your search.</li>';
    return;
  }

  els.deviceList.innerHTML = list.map((c) => {
    const s = c.enabled ? c.status?.state || 'connecting' : 'disabled';
    const active = alerts.active(c.id);
    const personOn = active.some((t) => t.type === 'person');
    const fireOn = active.some((t) => t.type === 'fire');
    const detail = s === 'error' && c.status?.detail ? c.status.detail : stateText(s);
    return `
      <li class="device ${state.activeId === c.id ? 'active' : ''} ${active.length ? 'alerting' : ''}" data-id="${c.id}" title="${escapeHtml(c.url)}">
        <label class="check" title="Show in live view">
          <input type="checkbox" data-action="toggle" ${state.selected.has(c.id) ? 'checked' : ''} aria-label="Show ${escapeHtml(c.name)} in live view">
          <span class="check-box">${icon('check')}</span>
        </label>
        <div class="device-main">
          <div class="device-name"><span class="status-dot" data-state="${s}"></span><span class="label">${escapeHtml(c.name)}</span></div>
          <div class="device-meta">${escapeHtml(c.host)}:${c.port} · <span class="${s === 'error' ? 'state-error' : ''}">${escapeHtml(detail)}</span></div>
        </div>
        <div class="device-flags">
          ${c.detectPerson ? icon('person', personOn ? 'on-person' : '') : ''}
          ${c.detectFire ? icon('fire', fireOn ? 'on-fire' : '') : ''}
        </div>
        <div class="device-actions">
          <button class="btn btn-ghost btn-icon" type="button" data-action="edit" title="Edit camera">${icon('edit')}</button>
          <button class="btn btn-ghost btn-icon" type="button" data-action="delete" title="Remove camera">${icon('trash')}</button>
        </div>
      </li>`;
  }).join('');
}

function tileInfo(id) {
  return {
    activeTracks: alerts.active(id),
    isActive: state.activeId === id,
    isFocused: state.focusedId === id,
    hasFrame: Boolean(frames.get(id)?.bitmap),
    recording: activeRecording(id),
  };
}

function updateTile(id) {
  const camera = cameraById(id);
  if (camera) grid.update(id, camera, tileInfo(id));
}

function updateAllTiles() {
  for (const id of visibleCameraIds()) updateTile(id);
}

function renderGrid() {
  const ids = visibleCameraIds();
  grid.show(ids, state.focusedId ? 'auto' : state.layout);
  for (const id of ids) updateTile(id);
  renderFilters();

  const empty = els.empty;
  empty.hidden = ids.length > 0;
  if (ids.length) return;
  const action = empty.querySelector('.empty-action');
  empty.classList.remove('success');
  action.hidden = true;
  if (!state.cameras.length) {
    empty.querySelector('.empty-title').textContent = 'No cameras configured';
    empty.querySelector('.empty-text').textContent =
      'Add an RTSP camera by IP address and port to start live monitoring with person and fire detection.';
    action.hidden = false;
    action.innerHTML = `${icon('plus')}<span>Add Camera</span>`;
    action.onclick = () => openCameraDialog();
  } else if (state.filterAlerting) {
    empty.classList.add('success');
    empty.querySelector('.empty-icon').innerHTML = icon('shield');
    empty.querySelector('.empty-title').textContent = 'No active alerts';
    empty.querySelector('.empty-text').textContent = 'All monitored areas are clear. Cameras will appear here automatically when an alert is raised.';
    return;
  } else {
    empty.querySelector('.empty-title').textContent = 'No cameras selected';
    empty.querySelector('.empty-text').textContent = 'Select cameras in the device list, or tick All Cameras to show every device.';
    action.hidden = false;
    action.textContent = 'Show All Cameras';
    action.onclick = () => selectAll(true);
  }
  empty.querySelector('.empty-icon').innerHTML = icon('camera-off');
}

function renderEvents() {
  els.eventCount.textContent = state.events.length;
  els.eventEmpty.hidden = state.events.length > 0;
  els.eventList.innerHTML = state.events.map((e) => {
    const track = alerts.tracks.get(`${e.cameraId}:${e.type}`);
    const active = !e.endedAt && track?.eventId === e.id && track.active;
    const stateLabel = active ? (e.acknowledged ? 'Acknowledged' : 'Active') : 'Cleared';
    const stateClass = active ? (e.acknowledged ? 'acknowledged' : 'active') : '';
    const duration = e.endedAt ? ` · ${formatDuration(e.endedAt - e.startedAt)}` : '';
    return `
      <li class="event ${e.type} ${active ? 'active' : ''} ${e.acknowledged ? '' : 'unacked'}" data-camera="${e.cameraId}">
        ${e.snapshot ? `<img class="event-thumb" src="${e.snapshot}" alt="Snapshot from ${escapeHtml(e.cameraName)}">` : '<div class="event-thumb"></div>'}
        <div class="event-body">
          <div class="event-title">${icon(e.type === 'fire' ? 'fire' : 'person')}${e.type === 'fire' ? 'Fire detected' : 'Person detected'}</div>
          <div class="event-camera">${escapeHtml(e.cameraName)}</div>
          <div class="event-meta">
            <span>${formatTime(e.startedAt)}${duration}</span>
            <span>${Math.round(e.peak * 100)}%</span>
            <span class="event-state ${stateClass}">${stateLabel}</span>
          </div>
          ${eventActions(e, active)}
        </div>
      </li>`;
  }).join('');
}

function eventActions(e, active) {
  const rec = e.recordingId && state.recordings.find((r) => r.id === e.recordingId);
  const buttons = [];
  if (active && !e.acknowledged) {
    buttons.push(`<button class="btn btn-secondary btn-sm" type="button" data-ack="${e.cameraId}">Acknowledge</button>`);
  }
  if (rec && rec.status === 'recording') {
    buttons.push('<span class="tag tag-live event-rec">Recording</span>');
  } else if (rec && (rec.status === 'completed' || rec.status === 'interrupted')) {
    buttons.push(`<button class="btn btn-ghost btn-sm" type="button" data-play="${rec.id}">${icon('play')}Play recording</button>`);
  }
  return buttons.length ? `<div class="recording-actions">${buttons.join('')}</div>` : '';
}

function selectAll(on) {
  state.filterAlerting = false;
  state.focusedId = null;
  state.selected = new Set(on ? state.cameras.map((c) => c.id) : []);
  saveView();
  renderAll();
}

// ---------------------------------------------------------------------------
// Camera dialog
// ---------------------------------------------------------------------------
const cameraDialog = $('#cameraDialog');
const cameraForm = $('#cameraForm');
let editingId = null;

function previewUrl() {
  const f = cameraForm.elements;
  const host = f.host.value.trim() || '<ip-address>';
  const port = f.port.value || '554';
  let path = f.path.value.trim() || '/';
  if (!path.startsWith('/')) path = `/${path}`;
  const user = f.username.value.trim();
  const hasPass = f.password.value || (editingId && cameraById(editingId)?.hasPassword);
  const auth = user ? `${user}${hasPass ? ':••••••' : ''}@` : '';
  $('#urlPreview').textContent = `rtsp://${auth}${host.includes(':') ? `[${host}]` : host}:${port}${path}`;
}

function openCameraDialog(camera = null) {
  editingId = camera?.id ?? null;
  cameraForm.reset();
  cameraForm.querySelectorAll('.invalid').forEach((el) => el.classList.remove('invalid'));
  $('#cameraFormError').hidden = true;
  $('#cameraDialogTitle').textContent = camera ? 'Edit Camera' : 'Add Camera';
  $('#cameraSubmit').textContent = camera ? 'Save Changes' : 'Add Camera';

  const f = cameraForm.elements;
  if (camera) {
    f.name.value = camera.name;
    f.host.value = camera.host;
    f.port.value = camera.port;
    f.username.value = camera.username || '';
    f.path.value = camera.path;
    f.transport.value = camera.transport;
    f.fps.value = camera.fps;
    f.detectPerson.checked = camera.detectPerson;
    f.detectFire.checked = camera.detectFire;
    f.enabled.checked = camera.enabled;
  }
  f.password.placeholder = camera?.hasPassword ? 'Leave blank to keep current password' : '';
  previewUrl();
  cameraDialog.showModal();
  f.name.focus();
}

cameraForm.addEventListener('input', previewUrl);

cameraForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const f = cameraForm.elements;
  const errorBox = $('#cameraFormError');
  cameraForm.querySelectorAll('.invalid').forEach((el) => el.classList.remove('invalid'));
  errorBox.hidden = true;

  const showError = (message, field) => {
    errorBox.textContent = message;
    errorBox.hidden = false;
    if (field && f[field]) {
      f[field].classList.add('invalid');
      f[field].focus();
    }
  };

  if (!f.name.value.trim()) return showError('Display name is required.', 'name');
  if (!f.host.value.trim()) return showError('IP address / hostname is required.', 'host');

  const payload = {
    name: f.name.value,
    host: f.host.value,
    port: f.port.value,
    username: f.username.value,
    path: f.path.value,
    transport: f.transport.value,
    fps: f.fps.value,
    detectPerson: f.detectPerson.checked,
    detectFire: f.detectFire.checked,
    enabled: f.enabled.checked,
  };
  if (f.password.value) payload.password = f.password.value;

  const submit = $('#cameraSubmit');
  const label = submit.textContent;
  submit.disabled = true;
  submit.textContent = 'Saving…';
  try {
    if (editingId) {
      await api.updateCamera(editingId, payload);
      toast(`Camera "${payload.name.trim()}" updated.`, 'success');
    } else {
      await api.createCamera(payload);
      toast(`Camera "${payload.name.trim()}" added. Connecting to stream…`, 'success');
    }
    cameraDialog.close();
    setCameras((await api.listCameras()).cameras);
  } catch (err) {
    showError(err.message, err.field);
  } finally {
    submit.disabled = false;
    submit.textContent = label;
  }
});

async function deleteCamera(camera) {
  const ok = await confirmDialog({
    title: 'Remove camera',
    text: `Remove "${camera.name}" (${camera.host}:${camera.port})? Its live stream and analytics will stop. Alert log entries are kept.`,
    confirmLabel: 'Remove Camera',
  });
  if (!ok) return;
  try {
    await api.deleteCamera(camera.id);
    toast(`Camera "${camera.name}" removed.`, 'success');
    setCameras((await api.listCameras()).cameras);
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---------------------------------------------------------------------------
// Settings dialog
// ---------------------------------------------------------------------------
const settingsDialog = $('#settingsDialog');
const settingsForm = $('#settingsForm');

function syncSettingsOutputs() {
  const f = settingsForm.elements;
  $('#o-personThreshold').textContent = `${f.personThreshold.value}%`;
  $('#o-volume').textContent = `${f.volume.value}%`;
  $('#o-analysisRate').textContent = `${f.analysisRate.value} / s`;
  settingsForm.querySelector('.auto-only').classList.toggle('disabled', f.recMode.value !== 'auto');
}

function openSettings() {
  const f = settingsForm.elements;
  f.personThreshold.value = settings.personThreshold;
  f.fireSensitivity.value = settings.fireSensitivity;
  f.analysisRate.value = settings.analysisRate;
  f.holdSeconds.value = settings.holdSeconds;
  f.volume.value = settings.volume;
  f.repeatAlarm.checked = settings.repeatAlarm;
  const rec = state.serverSettings.recording;
  f.recMode.value = rec.mode;
  f.recDuration.value = rec.durationMinutes;
  f.recPerson.checked = rec.triggerPerson;
  f.recFire.checked = rec.triggerFire;
  f.retentionDays.value = rec.retentionDays;
  syncSettingsOutputs();
  settingsDialog.showModal();
}

settingsForm.addEventListener('input', syncSettingsOutputs);
settingsForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const f = settingsForm.elements;

  // Recording settings are stored on the server and shared by every console.
  const duration = Number(f.recDuration.value);
  if (!Number.isInteger(duration) || duration < 1 || duration > 60) {
    toast('Recording length must be a whole number of minutes between 1 and 60.', 'error');
    f.recDuration.focus();
    return;
  }
  try {
    const { settings: saved } = await api.updateSettings({
      recording: {
        mode: f.recMode.value,
        durationMinutes: duration,
        triggerPerson: f.recPerson.checked,
        triggerFire: f.recFire.checked,
        retentionDays: Number(f.retentionDays.value || 0),
      },
    });
    state.serverSettings = saved;
    renderRecordingState();
  } catch (err) {
    toast(err.message, 'error');
    return;
  }

  settings.personThreshold = Number(f.personThreshold.value);
  settings.fireSensitivity = f.fireSensitivity.value;
  settings.analysisRate = Number(f.analysisRate.value);
  settings.holdSeconds = Math.min(120, Math.max(2, Number(f.holdSeconds.value) || DEFAULT_SETTINGS.holdSeconds));
  settings.volume = Number(f.volume.value);
  settings.repeatAlarm = f.repeatAlarm.checked;
  alarm.volume = settings.volume / 100;
  saveSettings();
  settingsDialog.close();
  toast('Settings saved.', 'success');
});

$('#btnTestAlarm').addEventListener('click', () => {
  alarm.unlock();
  const previous = alarm.volume;
  alarm.volume = Number(settingsForm.elements.volume.value) / 100;
  alarm.play('fire', { force: true });
  alarm.volume = previous;
});

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------
initDialogs();

$('#btnAddCamera').addEventListener('click', () => openCameraDialog());
$('#btnSettings').addEventListener('click', openSettings);
$('#recModeChip').addEventListener('click', openSettings);
$('#btnRecSettings').addEventListener('click', openSettings);
els.btnExitFocus.addEventListener('click', () => {
  state.focusedId = null;
  renderAll();
});

els.chkAll.addEventListener('change', () => {
  const total = state.cameras.length;
  const allSelected = state.cameras.every((c) => state.selected.has(c.id));
  selectAll(state.filterAlerting || !allSelected || total === 0);
});

els.chkAlerting.addEventListener('change', () => {
  state.filterAlerting = els.chkAlerting.checked;
  state.focusedId = null;
  saveView();
  renderAll();
});

els.layoutSelect.addEventListener('click', (event) => {
  const btn = event.target.closest('button[data-layout]');
  if (!btn) return;
  state.layout = btn.dataset.layout;
  state.focusedId = null;
  saveView();
  renderAll();
});

els.deviceSearch.addEventListener('input', () => {
  state.search = els.deviceSearch.value.trim();
  renderDevices();
});

els.deviceList.addEventListener('change', (event) => {
  if (event.target.dataset.action !== 'toggle') return;
  const id = event.target.closest('.device').dataset.id;
  if (event.target.checked) state.selected.add(id);
  else state.selected.delete(id);
  state.filterAlerting = false;
  state.focusedId = null;
  saveView();
  renderAll();
});

els.deviceList.addEventListener('click', (event) => {
  const item = event.target.closest('.device');
  if (!item || event.target.closest('label.check')) return;
  const camera = cameraById(item.dataset.id);
  if (!camera) return;
  const action = event.target.closest('[data-action]')?.dataset.action;
  if (action === 'edit') return openCameraDialog(camera);
  if (action === 'delete') return deleteCamera(camera);
  setActive(camera.id);
  grid.tiles.get(camera.id)?.el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
});

els.deviceList.addEventListener('dblclick', (event) => {
  const item = event.target.closest('.device');
  if (item && !event.target.closest('label.check, [data-action]')) toggleFocus(item.dataset.id);
});

els.eventList.addEventListener('click', (event) => {
  const playBtn = event.target.closest('[data-play]');
  if (playBtn) {
    const rec = state.recordings.find((r) => r.id === playBtn.dataset.play);
    if (rec) openPlayer(rec);
    return;
  }
  const ackBtn = event.target.closest('[data-ack]');
  if (ackBtn) {
    acknowledge(ackBtn.dataset.ack);
    return;
  }
  const item = event.target.closest('.event');
  if (item && cameraById(item.dataset.camera)) {
    state.focusedId = item.dataset.camera;
    state.activeId = item.dataset.camera;
    renderAll();
  }
});

$('#btnAckAll').addEventListener('click', () => acknowledge());
$('#btnClearLog').addEventListener('click', async () => {
  if (!state.events.length) return;
  const ok = await confirmDialog({
    title: 'Clear alert log',
    text: 'Remove all entries from the alert log? Active alerts remain active on their cameras.',
    confirmLabel: 'Clear Log',
  });
  if (!ok) return;
  state.events = [];
  renderEvents();
});

function renderMute() {
  els.btnMute.classList.toggle('active', alarm.muted);
  els.btnMute.setAttribute('aria-pressed', String(alarm.muted));
  els.btnMute.title = alarm.muted ? 'Alarm sound muted — click to unmute' : 'Mute alarm sound';
  els.btnMute.innerHTML = icon(alarm.muted ? 'mute' : 'sound');
}
els.btnMute.addEventListener('click', () => {
  alarm.muted = !alarm.muted;
  settings.muted = alarm.muted;
  saveSettings();
  renderMute();
  toast(alarm.muted ? 'Alarm sound muted. Visual alerts remain active.' : 'Alarm sound enabled.');
});

// Browsers only allow audio after a user gesture.
alarm.onBlockedChange = (blocked) => {
  els.audioBanner.hidden = !blocked;
};
const unlockAudio = () => {
  alarm.unlock();
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
};
document.addEventListener('pointerdown', unlockAudio, { once: true });
document.addEventListener('keydown', unlockAudio, { once: true });
els.audioBanner.hidden = !alarm.blocked;

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && state.focusedId && !document.querySelector('dialog[open]')) {
    state.focusedId = null;
    renderAll();
  }
});

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------
function tick() {
  els.clock.textContent = new Date().toLocaleString([], {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  alerts.tick();
  alarmTick();
  autoRecordTick();
  updateLiveRecordingTimes();
}

renderMute();
renderAll();
tick();
setInterval(tick, 1000);

api.listCameras()
  .then(({ cameras }) => setCameras(cameras))
  .catch((err) => toast(err.message, 'error', 6000));
Promise.all([api.getSettings(), api.listRecordings()])
  .then(([{ settings: serverSettings }, { recordings }]) => {
    state.serverSettings = serverSettings;
    state.recordings = recordings;
    renderRecordingState();
  })
  .catch(() => {});
live.connect();
engine.start();
