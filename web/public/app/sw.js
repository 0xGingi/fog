// Only for notifications while Fog is closed (Settings > Notifications). The push is empty: the server
// has nothing to say but "something arrived", and Fog fetches and decrypts it when it opens.
// It handles no page requests, so it never comes between Fog and its server.
const q = new URL(location.href).searchParams

self.addEventListener('push', (e) =>
  e.waitUntil(self.registration.showNotification('Fog', { body: q.get('text') || 'New message or call', icon: '/icon-192.png', tag: 'fog', renotify: true })),
)

self.addEventListener('notificationclick', (e) => {
  e.notification.close()
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((all) => {
      const open = all.find((c) => new URL(c.url).pathname.startsWith('/app/'))
      return open ? open.focus() : self.clients.openWindow('/app/')
    }),
  )
})
