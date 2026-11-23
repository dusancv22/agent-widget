// Agent Widget's service worker, for the phone page only.
//
// It does two things: show the notifications the hub sends (src/hub/remote/push.ts), and open
// the page on the right chat when one is tapped. It caches nothing and handles no requests, so
// every page and every piece of data still comes from the hub through the phone door, with all
// of its checks.
//
// The messages arrive encrypted for this browser and signed with the hub's key, but they are
// still checked here: text is clipped and the link must be a path on this site.

const MAX_TEXT = 200;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

/** A string from the message, clipped, or the fallback. */
function text(value, fallback) {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, MAX_TEXT) : fallback;
}

/** A path on this site, such as `/?open=…`. Anything that resolves to another site becomes the start page. */
function localPath(value) {
  if (typeof value !== 'string') return '/';
  try {
    const url = new URL(value, self.location.origin);
    return url.origin === self.location.origin ? url.pathname + url.search : '/';
  } catch {
    return '/';
  }
}

self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      let data = {};
      try {
        data = event.data ? event.data.json() : {};
      } catch {
        data = {};
      }
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      // Every message is shown: Safari ends a subscription after a few messages that show
      // nothing. While the page is open and in front, which shows the change and plays its own
      // sound, the notification makes no sound and the page takes it away once it is settled.
      const inFront = data.kind !== 'test' && windows.some((w) => w.visibilityState === 'visible' && w.focused);
      await self.registration.showNotification(text(data.title, 'Agent Widget'), {
        body: text(data.body, ''),
        tag: text(data.tag, 'agent-widget'),
        renotify: !inFront,
        silent: inFront,
        icon: '/icons/icon-192.png',
        badge: '/icons/badge-96.png',
        timestamp: typeof data.at === 'number' ? data.at : Date.now(),
        data: { url: localPath(data.url), sessionId: text(data.sessionId, ''), kind: text(data.kind, '') },
      });
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const url = new URL(localPath(data.url), self.location.origin).href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const open = windows[0];
      if (open) {
        // An open page switches to the chat itself, without reloading.
        if (data.sessionId) open.postMessage({ type: 'open', sessionId: data.sessionId });
        await open.focus();
        return;
      }
      await self.clients.openWindow(url);
    })(),
  );
});
