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
document.body.prepend(banner);

let sequence = 0;
// A browser disconnect invalidates probes already in flight. A completed probe
// can supersede ordinary responses that started before its successful headers.
let disconnectedEpoch = 0;
let confirmedEpoch = 0;
let failedEpoch = 0;

export function connectionEpoch() {
  return ++sequence;
}

export function isOffline() {
  return banner.textContent !== '';
}

function showStatus(text) {
  if (banner.textContent === text) return;
  banner.textContent = text;
  for (const status of dialogStatuses) status.textContent = text;
}

export function setOffline(epoch) {
  if (epoch === undefined) {
    disconnectedEpoch = connectionEpoch();
    confirmedEpoch = disconnectedEpoch;
  } else {
    if (epoch <= confirmedEpoch) return;
    failedEpoch = Math.max(failedEpoch, epoch);
  }
  showStatus('Offline — changes will save when you reconnect. Keep this tab open.');
}

function confirmRecovery(epoch) {
  confirmedEpoch = epoch;
  showStatus('');
}

export function setOnline(epoch = connectionEpoch()) {
  if (epoch < Math.max(confirmedEpoch, failedEpoch)) return;
  confirmRecovery(epoch);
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
      // The headers prove reachability only for requests already in flight here.
      const cutoff = sequence;
      await response.json();
      if (epoch >= disconnectedEpoch) setOnline(cutoff);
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
