/* SalonHub Notification Service Worker
 *
 * Lightweight SW that lets the page show OS-level notifications
 * even when the tab is backgrounded / minimised. Avoids any external
 * push provider (no FCM / VAPID needed).
 *
 * The page sends notifications via:
 *   navigator.serviceWorker.controller.postMessage({
 *     type: 'show-notification',
 *     title, body, tag, url
 *   })
 *
 * On notification click, the SW focuses the existing tab (or opens one).
 */

/* Installed app ("Add to desktop"): browsers only offer Install when a service
 * worker handles page loads. Pages always come from the network (so a new
 * deploy shows at once); only when the network is down do we show a small
 * offline page instead of the browser's error. Nothing else is cached. */
const OFFLINE_CACHE = 'salonhub-offline-v1';
const OFFLINE_URL = '/offline.html';

self.addEventListener('install', (event) => {
  // Activate immediately so the very first registration can post messages.
  event.waitUntil(caches.open(OFFLINE_CACHE).then((c) => c.addAll([OFFLINE_URL, '/icons/icon-192.png'])).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.mode !== 'navigate') return; // API calls, scripts and images go straight to the network
  event.respondWith(
    fetch(req).catch(() => caches.match(OFFLINE_URL).then((r) => r || Response.error())),
  );
});

self.addEventListener('activate', (event) => {
  // Take control of all uncontrolled clients (existing pages) right away.
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'show-notification') {
    const title = data.title || 'SalonHub';
    const body = data.body || '';
    const tag = data.tag || 'salonhub';
    const url = data.url || '/';
    event.waitUntil(
      self.registration.showNotification(title, {
        body,
        tag,
        icon: '/icons/icon-192.png',
        badge: '/icons/favicon-32.png',
        requireInteraction: !!data.requireInteraction,
        data: { url },
      })
    );
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientsArr) => {
      // Try focusing an existing window
      for (const client of clientsArr) {
        try {
          if ('focus' in client) {
            client.focus();
            // Navigate the focused client to the target URL
            if ('navigate' in client && targetUrl) {
              try { client.navigate(targetUrl); } catch (e) { /* ignore */ }
            }
            return;
          }
        } catch (e) { /* ignore */ }
      }
      // Otherwise open a new window
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
