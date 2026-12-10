export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

export const icon = (name, cls = '') => `<svg class="${cls}"><use href="#i-${name}"/></svg>`;

export function formatTime(date) {
  return new Date(date).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

export function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

const STATE_TEXT = {
  online: 'Live',
  connecting: 'Connecting',
  reconnecting: 'Reconnecting',
  error: 'Offline',
  disabled: 'Disabled',
  stopped: 'Stopped',
};
export const stateText = (state) => STATE_TEXT[state] || 'Unknown';

export function toast(message, kind = 'info', timeout = 3800) {
  const host = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  el.textContent = message;
  host.appendChild(el);
  setTimeout(() => {
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 300);
  }, timeout);
}

export function confirmDialog({ title, text, confirmLabel = 'Confirm' }) {
  const dialog = document.getElementById('confirmDialog');
  dialog.querySelector('#confirmTitle').textContent = title;
  dialog.querySelector('#confirmText').textContent = text;
  dialog.querySelector('#confirmOk').textContent = confirmLabel;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
  });
}

/** Wires [data-close] buttons inside every dialog. */
export function initDialogs() {
  document.querySelectorAll('dialog').forEach((dialog) => {
    dialog.querySelectorAll('[data-close]').forEach((btn) => btn.addEventListener('click', () => dialog.close()));
  });
}
