// Production cache for weak or intermittent networks:
// - Strictly cache-first ONLY for content-hashed (immutable) URLs so modified files never stay stale.
// - Network-first with HTTP revalidation ("no-cache") for HTML navigations, PDFs and unversioned files.
const ASSET_CACHE = "archive-b-my4nzpr3-assets";
const DATA_CACHE = "archive-b-my4nzpr3-data";
const MEDIA_CACHE = "archive-media-v2";
const MAX_MEDIA = 420;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((k) => k !== ASSET_CACHE && k !== DATA_CACHE && k !== MEDIA_CACHE).map((k) => caches.delete(k)),
      ),
    ).then(() => self.clients.claim()),
  );
});

async function trimCache(name, max) {
  const cache = await caches.open(name);
  const keys = await cache.keys();
  if (keys.length > max) await Promise.all(keys.slice(0, keys.length - max).map((k) => cache.delete(k)));
}

// Drop older ?v= revisions of the same pathname from MEDIA_CACHE when a new revision is cached.
async function evictOlderVersions(cache, url) {
  if (!url.searchParams.has("v")) return;
  const keys = await cache.keys();
  await Promise.all(
    keys
      .filter((k) => {
        const u = new URL(k.url);
        return u.pathname === url.pathname && u.search !== url.search;
      })
      .map((k) => cache.delete(k)),
  );
}

const isHashedFig = (url) =>
  url.pathname.startsWith("/livre/fig/") && (/-[a-f0-9]{8,}\.[^.]+$/i.test(url.pathname) || url.searchParams.has("v"));
const isHashedData = (url) =>
  (url.pathname.startsWith("/livre-data/") && (/-[a-f0-9]{8,}\.json$/i.test(url.pathname) || url.searchParams.has("v"))) ||
  /^\/doc-data\/[a-f0-9]{8,}\//i.test(url.pathname);
const isImmutableScan = (url) =>
  url.pathname.startsWith("/scans/") && (/\/x[a-f0-9]{20}\.jpg$/i.test(url.pathname) || url.searchParams.has("v"));

async function cacheFirst(cacheName, req, { trim = false, evictUrl = null } = {}) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) {
    cache.put(req, res.clone());
    if (evictUrl) evictOlderVersions(cache, evictUrl);
    if (trim) trimCache(cacheName, MAX_MEDIA);
  }
  return res;
}

async function networkFirstRevalidate(cacheName, req, fallbackUrl = null) {
  try {
    const res = await fetch(req, { cache: "no-cache" });
    if (res.ok && cacheName) caches.open(cacheName).then((c) => c.put(req, res.clone()));
    return res;
  } catch {
    const hit = await caches.match(req);
    if (hit) return hit;
    return fallbackUrl ? caches.match(fallbackUrl) : Response.error();
  }
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.includes("/api/")) return;

  // Build freshness beacon and PDF downloads: always revalidate with origin, never serve stale.
  if (url.pathname === "/build.json" || url.pathname.endsWith(".pdf")) {
    event.respondWith(fetch(req, { cache: "no-cache" }));
    return;
  }

  // Content-hashed JS/CSS chunks: cache-first forever.
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(cacheFirst(ASSET_CACHE, req));
    return;
  }

  // Content-hashed split JSONs (livre-data & doc-data): cache-first per build version.
  if (isHashedData(url)) {
    event.respondWith(cacheFirst(DATA_CACHE, req));
    return;
  }

  // Content-hashed media (BD images, hashed book figures, hashed/versioned scans): cache-first LRU.
  if (url.pathname.startsWith("/bd-img/") || isHashedFig(url) || isImmutableScan(url)) {
    event.respondWith(cacheFirst(MEDIA_CACHE, req, { trim: true, evictUrl: url }));
    return;
  }

  // Legacy unversioned data/media links: network-first with ETag revalidation so they never stay stale.
  if (
    url.pathname.startsWith("/livre-data/") ||
    url.pathname.startsWith("/doc-data/") ||
    url.pathname.startsWith("/livre/fig/") ||
    url.pathname.startsWith("/scans/")
  ) {
    event.respondWith(networkFirstRevalidate(DATA_CACHE, req));
    return;
  }

  // Pages: network-first with HTTP ETag revalidation ("no-cache") so new deployments appear on
  // normal navigation without Shift-Refresh. Offline, serve cached page or home shell.
  if (req.mode === "navigate") {
    event.respondWith(networkFirstRevalidate(ASSET_CACHE, req, "/"));
  }
});
