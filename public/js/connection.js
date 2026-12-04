// Shared server connection indicator for the board, Quick notes and Focus.
const banner = document.createElement('div');
banner.setAttribute('role', 'status');
banner.setAttribute('aria-live', 'polite');
const dialogStatuses = Array.from(document.querySelectorAll('dialog'), dialog => {
  const status = banner.cloneNode();
  status.className = 'offline-dialog-status';
  dialog.append(status);
  return status;
});
banner.id = 'offline-banner';
const mount = document.querySelector('[data-connection-banner]') ?? document.body;
mount.prepend(banner);

let sequence = 0;
let statusEpoch = 0;

export function connectionEpoch() {
  return ++sequence;
}

export function isOffline() {
  return banner.textContent !== '';
}

function showStatus(epoch, text) {
  if (epoch < statusEpoch) return;
  statusEpoch = epoch;
  if (banner.textContent === text) return;
  banner.textContent = text;
  for (const status of dialogStatuses) status.textContent = text;
}

export function setOffline(epoch = connectionEpoch()) {
  showStatus(epoch, 'Offline — changes will save when you reconnect. Keep this tab open.');
}

export function setOnline(epoch = connectionEpoch()) {
  showStatus(epoch, '');
}

export async function readJSON(url, { requireOk = false } = {}) {
  const epoch = connectionEpoch();
  try {
    const response = await fetch(url);
    const unavailable = response.status >= 500 || response.headers.get('X-Mila-Cache') === 'hit';
    if (unavailable) setOffline(epoch);
    const data = requireOk && !response.ok ? null : await response.json();
    if (!unavailable) setOnline(epoch);
    return data;
  } catch (error) {
    setOffline(epoch);
    throw error;
  }
}

async function checkConnection() {
  if (!isOffline()) return;
  const epoch = connectionEpoch();
  try {
    // The query bypasses the service worker, and no-store bypasses the HTTP cache.
    const response = await fetch('/api/health?check', { cache: 'no-store' });
    if (response.ok) {
      await response.json();
      setOnline(epoch);
    }
  } catch {
    // Still unreachable. Try again only on the next browser event.
  }
}

window.addEventListener('offline', () => setOffline());
window.addEventListener('online', checkConnection);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void checkConnection();
});
