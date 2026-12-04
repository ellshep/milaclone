// Shared server connection indicator for the board, Quick notes and Focus.
const banner = document.createElement('div');
banner.id = 'offline-banner';
banner.setAttribute('role', 'status');
banner.setAttribute('aria-live', 'polite');
const mount = document.querySelector('[data-connection-banner]') ?? document.body;
mount.prepend(banner);

let offline = false;

export function isOffline() {
  return offline;
}

export function setOffline() {
  if (isOffline()) return;
  offline = true;
  banner.textContent = 'Offline — changes will save when you reconnect. Keep this tab open.';
}

export function setOnline() {
  if (!isOffline()) return;
  offline = false;
  banner.textContent = '';
}

// Keep the caller's response and error handling, even for a cached read.
export async function read(url) {
  try {
    const response = await fetch(url);
    if (response.status >= 500 || response.headers.get('X-Mila-Cache') === 'hit') setOffline();
    else setOnline();
    return response;
  } catch (error) {
    setOffline();
    throw error;
  }
}

async function checkConnection() {
  if (!isOffline()) return;
  try {
    // The query bypasses the service worker, and no-store bypasses the HTTP cache.
    const response = await fetch('/api/health?check', { cache: 'no-store' });
    if (response.ok) setOnline();
  } catch {
    // Still unreachable. Try again only on the next browser event.
  }
}

window.addEventListener('offline', setOffline);
window.addEventListener('online', checkConnection);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void checkConnection();
});
