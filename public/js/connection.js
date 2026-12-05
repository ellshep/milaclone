// Shared server connection indicator for the board, Quick notes and Focus.
const styles = document.createElement('style');
styles.textContent = `
/* Keep the empty live region available to screen readers before its first update. */
#offline-banner {
  position: fixed;
  inset: 0 0 auto;
  z-index: 140; /* above Quick notes; modal dialogs are in the top layer */
  pointer-events: none;
}

#offline-banner:not(:empty) {
  padding: calc(6px + env(safe-area-inset-top)) max(8px, env(safe-area-inset-right)) 6px
    max(8px, env(safe-area-inset-left));
  background: var(--offline-bg, var(--fx-bg, var(--rail-bg)));
  color: var(--offline-ink, var(--fx-ink, var(--ink)));
  font-size: 12px;
  font-weight: 600;
  line-height: 16px;
  text-align: center;
}

.offline-dialog-status {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

.focus-header,
body[data-mode] > nav.controls {
  position: fixed;
  top: calc(34px + env(safe-area-inset-top));
  right: calc(22px + env(safe-area-inset-right));
  z-index: 3;
}

@media (max-width: 480px) {
  .focus-header,
  body[data-mode] > nav.controls {
    top: calc(50px + env(safe-area-inset-top));
  }
}

#offline-banner:not(:empty) ~ .focus-header #refresh,
body[data-mode] > #offline-banner:not(:empty) ~ nav.controls,
body[data-mode][data-focus-load-failed] > nav.controls,
body[data-mode] > nav.controls:focus-within,
body[data-mode] > nav.controls #refresh {
  opacity: 1;
}
`;
document.head.append(styles);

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
// A browser disconnect invalidates requests already in flight. Otherwise a
// complete response confirms reachability as of the arrival of its headers.
let disconnectedEpoch = 0;
let confirmedEpoch = 0;
let failedEpoch = 0;
const cachedReads = new WeakMap();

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

export function setOnline(epoch = connectionEpoch(), cutoff = epoch) {
  if (epoch < disconnectedEpoch || cutoff < Math.max(confirmedEpoch, failedEpoch)) return;
  confirmedEpoch = cutoff;
  showStatus('');
}

function announceCachedRead(epoch, cutoff) {
  if (epoch >= disconnectedEpoch) setOffline(cutoff);
}

// A deferred cache hit reports an outage only after its caller accepts the data.
export function acceptCachedRead(data) {
  const epochs = cachedReads.get(data);
  if (cachedReads.delete(data)) announceCachedRead(epochs.epoch, epochs.cutoff);
}

export function isCachedRead(data) {
  return cachedReads.has(data);
}

function confirmRead(epoch, cutoff, startedOnline) {
  if (startedOnline && navigator.onLine !== false) setOnline(epoch, cutoff);
}

export async function readJSON(url, { requireOk = false, deferCache = false, includeErrorStatus = false } = {}) {
  const epoch = connectionEpoch();
  const startedOnline = navigator.onLine !== false;
  try {
    const response = await fetch(url);
    const cutoff = connectionEpoch();
    const unavailable = response.status >= 500;
    const cached = response.headers.get('X-Mila-Cache') === 'hit';
    if (unavailable) setOffline(epoch);
    if (requireOk && !response.ok) {
      if (!unavailable && !cached)
        void response.text().then(
          body => {
            try {
              JSON.parse(body);
            } catch {
              return;
            }
            confirmRead(epoch, cutoff, startedOnline);
          },
          () => setOffline(epoch)
        );
      return null;
    }
    const data = await response.json();
    if (cached && response.ok) {
      if (!deferCache) announceCachedRead(epoch, cutoff);
      else if (data && typeof data === 'object') cachedReads.set(data, { epoch, cutoff });
    } else if (!cached && !unavailable) confirmRead(epoch, cutoff, startedOnline);
    return includeErrorStatus && !response.ok ? { ...data, errorStatus: response.status } : data;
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
    if (!response.ok) {
      setOffline(epoch);
      return;
    }
    const cutoff = connectionEpoch();
    await response.json();
    setOnline(epoch, cutoff);
  } catch {
    setOffline(epoch);
  }
}

if (navigator.onLine === false) setOffline();
window.addEventListener('offline', () => setOffline());
window.addEventListener('online', checkConnection);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void checkConnection();
});
