const CACHE = "gam3ia-shell-v11";
const ASSETS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./manifest.webmanifest?v=11",
  "./qrcode.js",
  "./qrcode.js?v=11",
  "./jsQR.js",
  "./jsQR.js?v=11",
  "./noble-secp256k1.js",
  "./noble-secp256k1.js?v=11",
  "./icons/icon-192.png",
  "./icons/icon-192.png?v=11",
  "./icons/crowdfunding.png",
  "./icons/crowdfunding.png?v=11"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(ASSETS);
      await self.skipWaiting();
      if (!self.registration.active) return;
      const clients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true
      });
      for (const client of clients) {
        client.postMessage({ type: "UPDATE_READY" });
      }
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

function isNavigation(request, url) {
  return request.mode === "navigate" || url.pathname.endsWith("/index.html");
}

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request, { cache: "reload" });
    if (response && response.ok) {
      await cache.put(request, response.clone());
      await cache.put("./index.html", response.clone());
    }
    return response;
  } catch (error) {
    const cached =
      (await cache.match(request)) ||
      (await cache.match("./index.html")) ||
      (await cache.match("./"));
    if (cached) return cached;
    throw error;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request, { ignoreSearch: true });
  if (cached) return cached;
  const response = await fetch(request, { cache: "reload" });
  if (response && response.ok) {
    await cache.put(request, response.clone());
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (isNavigation(request, url)) {
    event.respondWith(networkFirst(request));
    return;
  }

  event.respondWith(cacheFirst(request));
});
