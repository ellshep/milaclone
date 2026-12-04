import { afterEach, expect, it, vi } from 'vitest';
import { isOffline, read, setOffline, setOnline } from '../../public/js/connection.js';

const status = () => document.querySelector('#offline-banner');

afterEach(() => {
  setOnline();
  vi.restoreAllMocks();
});

// #243: one polite live region announces the message once per outage.
it('shows one banner, leaves it alone on repeated offline calls and clears it on reconnect', () => {
  const banner = status();
  const changes = new MutationObserver(() => {});
  changes.observe(banner, { childList: true });
  try {
    expect(banner.getAttribute('role')).toBe('status');
    expect(banner.getAttribute('aria-live')).toBe('polite');
    expect(banner.textContent).toBe('');

    setOffline();
    setOffline();
    expect(isOffline()).toBe(true);
    expect(banner.textContent).toBe('Offline — changes will save when you reconnect. Keep this tab open.');
    expect(document.querySelectorAll('#offline-banner')).toHaveLength(1);
    expect(changes.takeRecords()).toHaveLength(1);

    setOnline();
    setOnline();
    expect(isOffline()).toBe(false);
    expect(banner.textContent).toBe('');
    expect(changes.takeRecords()).toHaveLength(1);
  } finally {
    changes.disconnect();
  }
});

// #243: a failed read still rejects for its caller and activates the banner.
it('shows the banner if the board read throws', async () => {
  const error = new TypeError('Failed to fetch');
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(error);
  await expect(read('/api/root')).rejects.toBe(error);
  expect(isOffline()).toBe(true);
});

// #243: reconnection events are signals to check the server, not proof of recovery.
it('checks on online and visible events during an outage but only clears after a successful check', async () => {
  const requests = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(Response.json({ error: 'Service unavailable' }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const changeVisibility = () => document.dispatchEvent(new Event('visibilitychange'));

  window.dispatchEvent(new Event('online'));
  expect(requests).not.toHaveBeenCalled();
  window.dispatchEvent(new Event('offline'));
  expect(isOffline()).toBe(true);
  changeVisibility();
  expect(requests).not.toHaveBeenCalled();

  window.dispatchEvent(new Event('online'));
  await Promise.resolve();
  expect(isOffline()).toBe(true);
  visibility.mockReturnValue('visible');
  changeVisibility();
  await Promise.resolve();
  expect(isOffline()).toBe(true);
  changeVisibility();
  await Promise.resolve();
  expect(isOffline()).toBe(false);
  expect(requests.mock.calls).toEqual(Array.from({ length: 3 }, () => ['/api/health?check', { cache: 'no-store' }]));
});
