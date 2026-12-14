// Let saved pages on the old origin follow the server redirect on navigation.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))
self.addEventListener('activate', event => event.waitUntil(self.registration.unregister()))
