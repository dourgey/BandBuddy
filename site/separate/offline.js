// This worker controls only the separator. User audio never enters the cache.
// Bump this version when changing any file in the offline set.
const PREFIX = 'bandbuddy-separator-shell-'
const CACHE = PREFIX + '8' + self.location.search
const base = self.registration.scope
const assets = [
  './', './index.html', './style.css', './app.js', './player.js', './audio.js',
  './worker.js', './model.js', './dsp.js', './fft.js', './kernels.js', './network.js',
  './license.txt', './demo.mp3', '../assets/icon.png', '../toolbox/common.css'
].map(path => new URL(path, base).href)

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE)
    await cache.addAll(assets.map(url => new Request(url, { cache: 'reload' })))
    await self.skipWaiting()
  })())
})

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(PREFIX) && key !== CACHE) await caches.delete(key)
    }
    await self.clients.claim()
  })())
})

self.addEventListener('fetch', event => {
  const request = event.request
  const url = new URL(request.url)
  url.search = ''
  if (request.method !== 'GET' || !assets.includes(url.href)) return
  event.respondWith((async () => {
    const cache = await caches.open(CACHE)
    return await cache.match(url.href) || fetch(request)
  })())
})
