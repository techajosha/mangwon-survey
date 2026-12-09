// Offline support. The app's own files: network first (so a deploy shows up at the next online start), the cache when
// offline or slow. The vendor bundles: from the cache, refreshed in the background. OpenStreetMap tiles: kept once seen
// (only those the surveyor looked at, never prefetched), capped. Calls to the Claude API and Overpass are not touched.

const SHELL = "survey-shell-1", TILES = "survey-tiles-1", MAX_TILES = 3000;
const FILES = ["./", "index.html", "app.css", "app.js", "schema.js", "store.js", "ai.js", "manifest.webmanifest",
    "icon.svg", "icon-192.png", "icon-512.png", "data/slice.json", "vendor/leaflet.js", "vendor/leaflet.css", "vendor/anthropic.js"];

self.addEventListener("install", ev => {
    ev.waitUntil(caches.open(SHELL).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", ev => {
    ev.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== SHELL && k !== TILES).map(k => caches.delete(k))))
        .then(() => self.clients.claim()));
});

function timeout(ms) { return new Promise((_, reject) => setTimeout(() => reject(new Error("slow")), ms)); }

async function networkFirst(req) {
    const cache = await caches.open(SHELL);
    try {
        const res = await Promise.race([fetch(req), timeout(4000)]);
        if (res.ok) cache.put(req, res.clone());
        return res;
    } catch (e) {
        const hit = await cache.match(req, { ignoreSearch: true });
        if (hit) return hit;
        if (req.mode === "navigate") { const home = await cache.match("index.html"); if (home) return home; }
        throw e;
    }
}

async function staleWhileRevalidate(req) {
    const cache = await caches.open(SHELL);
    const hit = await cache.match(req);
    const fresh = fetch(req).then(res => { if (res.ok) cache.put(req, res.clone()); return res; }).catch(() => null);
    return hit || (await fresh) || Response.error();
}

let trimming = false;
async function tile(req) {
    const cache = await caches.open(TILES);
    const hit = await cache.match(req);
    if (hit) return hit;
    const res = await fetch(req);
    if (res.ok) {
        await cache.put(req, res.clone());
        if (!trimming) {
            trimming = true;
            cache.keys().then(keys => Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_TILES)).map(k => cache.delete(k))))
                .finally(() => { trimming = false; });
        }
    }
    return res;
}

self.addEventListener("fetch", ev => {
    const req = ev.request;
    if (req.method !== "GET") return;
    const url = new URL(req.url);
    if (url.hostname === "tile.openstreetmap.org") { ev.respondWith(tile(req)); return; }
    if (url.origin !== self.location.origin) return;
    if (url.pathname.includes("/vendor/")) { ev.respondWith(staleWhileRevalidate(req)); return; }
    ev.respondWith(networkFirst(req));
});
