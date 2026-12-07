// V7.4 (07-Dec-2026): Day's Flight Schedule is no longer installable (only the Control Panel is).
// Browsers that installed V5-V7.3 fetch this once: it clears its cache and unregisters itself.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) await caches.delete(k);
  await self.registration.unregister();
})()));
