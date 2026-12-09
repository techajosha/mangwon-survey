// Mangwon building survey: the map, the building sheet (photos, AI pre-fill, the form), the menu (export, settings,
// footprints) and the offline queue for AI pre-fills. Data lives in IndexedDB (store.js); nothing leaves the phone
// except the photos sent to the Claude API for a pre-fill and the export the surveyor shares.

import { FIELDS, FIELD, AI_FIELDS, SWATCHES, emptyValues, statusOf, buildExport, parseExport } from "./schema.js";
import { records, photos, meta, persist, usage } from "./store.js";
import * as AI from "./ai.js";

const $ = id => document.getElementById(id);
const el = (tag, attrs = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === "class") e.className = v; else if (k === "text") e.textContent = v;
        else if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v === true ? "" : v);
    }
    for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) e.append(c);
    return e;
};

const S = {
    base: null,            // data/slice.json: frame, origin, buildings, streets, credits
    buildings: [], byId: new Map(), layers: new Map(),
    recs: new Map(), sel: null, settings: null, footprints: null,
    map: null, tiles: null, streets: null, me: null, watching: false,
    urls: [], aiRunning: false, viewing: null,
};
const STYLE = {
    none: { fillColor: "#ffffff", fillOpacity: 0.35 }, started: { fillColor: "#f6ad55", fillOpacity: 0.6 },
    ai: { fillColor: "#9f7aea", fillOpacity: 0.6 }, done: { fillColor: "#48bb78", fillOpacity: 0.65 },
};
// The map's credits (Overture's attribution page: the buildings theme is ODbL, with OSM's line; Shi et al.'s
// footprints are CC BY 4.0)
const ATTRIBUTION = '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, '
    + '<a href="https://overturemaps.org">Overture Maps Foundation</a> (<a href="https://opendatacommons.org/licenses/odbl/">ODbL</a>)'
    + ' · footprints OSM lacks: <a href="https://doi.org/10.5281/zenodo.8174931">Shi et al. 2023</a>'
    + ' (<a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>)';
const OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter", "https://overpass.private.coffee/api/interpreter"];

// ── geometry (metres round the slice's origin; the same flat projection as tools/slice/bake.py) ─────────────────
let KX = 1, KZ = 110950, O = [0, 0];
const xz = ([lat, lon]) => [(lon - O[1]) * KX, (lat - O[0]) * KZ];
function areaOf(ring) {
    let a = 0; const p = ring.map(xz);
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) a += p[j][0] * p[i][1] - p[i][0] * p[j][1];
    return Math.abs(a / 2);
}
function centroidOf(ring) {
    const p = ring.map(xz); let a = 0, cx = 0, cz = 0;
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
        const f = p[j][0] * p[i][1] - p[i][0] * p[j][1]; a += f; cx += (p[j][0] + p[i][0]) * f; cz += (p[j][1] + p[i][1]) * f;
    }
    if (Math.abs(a) < 1e-9) { const n = ring.length; return [ring.reduce((s, q) => s + q[0], 0) / n, ring.reduce((s, q) => s + q[1], 0) / n]; }
    cx /= 3 * a; cz /= 3 * a;
    return [+(O[0] + cz / KZ).toFixed(7), +(O[1] + cx / KX).toFixed(7)];
}
function inside([lat, lon], ring) {
    let c = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [ai, bi] = ring[i], [aj, bj] = ring[j];
        if ((ai > lat) !== (aj > lat) && lon < (bj - bi) * (lat - ai) / (aj - ai) + bi) c = !c;
    }
    return c;
}
const dist = (a, b) => { const p = xz(a), q = xz(b); return Math.hypot(p[0] - q[0], p[1] - q[1]); };

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────────────────────
let toastTimer = 0;
function toast(msg, ms = 2600) {
    const t = $("toast"); t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const now = () => new Date().toISOString();
const label = (k, v) => (FIELD[k].options.find(o => o[0] === v) || [v, v])[1];

function recOf(id, create = false) {
    let r = S.recs.get(id);
    if (!r && create) {
        const b = S.byId.get(id);
        r = { id, values: emptyValues(), photos: [], done: false, updated: now(), centroid: b ? b.centroid : null, src: b ? b.src : null, ai: {} };
        S.recs.set(id, r);
    }
    return r;
}
async function save(rec) {
    rec.updated = now();
    await records.put(rec);
    restyle(rec.id); progress();
}

// ── boot ────────────────────────────────────────────────────────────────────────────────────────────────────────
async function boot() {
    S.settings = { apiKey: "", model: AI.DEFAULT_MODEL, autoAi: true, tiles: true, ...((await meta.get("settings")) || {}) };
    S.base = await (await fetch("data/slice.json")).json();
    O = S.base.origin; KX = 111320 * Math.cos(O[0] * Math.PI / 180);
    S.footprints = (await meta.get("footprints")) || null;
    setBuildings(S.footprints ? S.footprints.buildings : S.base.buildings);
    for (const r of await records.all()) S.recs.set(r.id, r);
    initMap();
    drawBuildings();
    progress();
    bindUi();
    const id = decodeURIComponent(location.hash.slice(1));
    if (S.byId.has(id)) select(id, { fit: true });
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(e => console.warn("service worker", e));
    addEventListener("online", () => { net(); runQueue(); });
    addEventListener("offline", net);
    net();
    setInterval(runQueue, 60_000);
    runQueue();
}

function setBuildings(list) {
    S.buildings = list.map(b => ({ ...b, centroid: centroidOf(b.ring), area: areaOf(b.ring) }));
    S.byId = new Map(S.buildings.map(b => [b.id, b]));
}

// ── map ─────────────────────────────────────────────────────────────────────────────────────────────────────────
function initMap() {
    const [[s, w], [n, e]] = S.base.frame;
    const map = S.map = L.map("map", { zoomControl: false, maxZoom: 22, minZoom: 15, zoomSnap: 0.25, attributionControl: true });
    map.attributionControl.setPrefix(false);
    map.fitBounds([[s, w], [n, e]], { padding: [10, 10] });
    map.setMaxBounds([[s - 0.004, w - 0.005], [n + 0.004, e + 0.005]]);
    // the tiles carry no attribution of their own: the footprints and streets are OSM data too, so the credits below
    // stay on the map whether the background is on or not (and the sheet never covers them: app.css, --sheet-h)
    S.tiles = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxNativeZoom: 19, maxZoom: 22, crossOrigin: true });
    if (S.settings.tiles) S.tiles.addTo(map);
    const W = { main: 7, road: 5, lane: 3.5, alley: 2.5, foot: 1.5 };
    S.streets = L.layerGroup(S.base.streets.map(st => L.polyline(st.line, {
        color: "#ffffff", weight: W[st.kind] || 2, opacity: S.settings.tiles ? 0.35 : 0.95, interactive: false })));
    S.streets.addTo(map);
    L.rectangle([[s, w], [n, e]], { color: "#1f2933", weight: 1.5, dashArray: "6 5", fill: false, interactive: false }).addTo(map);
    map.attributionControl.addAttribution(ATTRIBUTION);
    map.on("locationfound", ev => {
        const first = !S.me;
        if (!S.me) S.me = { dot: L.circleMarker(ev.latlng, { radius: 7, color: "#fff", weight: 2, fillColor: "#2b6cb0", fillOpacity: 1 }).addTo(map),
                             acc: L.circle(ev.latlng, { radius: ev.accuracy, color: "#2b6cb0", weight: 1, fillOpacity: 0.08, interactive: false }).addTo(map) };
        S.me.dot.setLatLng(ev.latlng); S.me.acc.setLatLng(ev.latlng).setRadius(ev.accuracy);
        if (first) map.panTo(ev.latlng);
    });
    map.on("locationerror", ev => { toast("No position: " + ev.message); locate(false); });
}

function drawBuildings() {
    for (const lyr of S.layers.values()) lyr.remove();
    S.layers.clear();
    for (const b of S.buildings) {
        const lyr = L.polygon(b.ring, { color: "#2b6cb0", weight: 1.5, dashArray: b.src === "overture" ? "4 3" : null, ...STYLE.none });
        lyr.on("click", () => select(b.id, { fit: false }));
        lyr.addTo(S.map);
        S.layers.set(b.id, lyr);
        restyle(b.id);
    }
}

function restyle(id) {
    const lyr = S.layers.get(id); if (!lyr) return;
    const sel = S.sel === id;
    lyr.setStyle({ ...STYLE[statusOf(S.recs.get(id))], color: sel ? "#e53e3e" : "#2b6cb0", weight: sel ? 4 : 1.5 });
    if (sel) lyr.bringToFront();
}

function locate(on = !S.watching) {
    S.watching = on;
    $("locate").classList.toggle("on", on);
    if (on) S.map.locate({ watch: true, enableHighAccuracy: true, setView: false });
    else { S.map.stopLocate(); if (S.me) { S.me.dot.remove(); S.me.acc.remove(); S.me = null; } }
}

function progress() {
    const c = { none: 0, started: 0, ai: 0, done: 0 };
    for (const b of S.buildings) c[statusOf(S.recs.get(b.id))]++;
    const dot = k => el("span", { class: "dot", style: `background:${STYLE[k].fillColor}` });
    $("progress").replaceChildren(
        el("b", { text: `${c.done}/${S.buildings.length} done` }),
        dot("started"), `${c.started}`, dot("ai"), `${c.ai}`,
    );
    $("progress").title = `${c.done} done, ${c.started} started, ${c.ai} with AI values to check, ${c.none} not started`;
}

function net() {
    const waiting = [...S.recs.values()].filter(r => r.ai && r.ai.pending).length;
    const n = $("net");
    const msg = !navigator.onLine ? "offline" + (waiting ? ` · ${waiting} AI waiting` : "") : waiting ? `AI: ${waiting} waiting` : "";
    n.textContent = msg; n.hidden = !msg;
}

// ── the building sheet ──────────────────────────────────────────────────────────────────────────────────────────
function select(id, { fit = true } = {}) {
    const prev = S.sel;
    if (prev && prev !== id) leaving(prev);
    S.sel = id;
    if (prev) restyle(prev);
    restyle(id);
    history.replaceState(null, "", "#" + encodeURIComponent(id));
    renderSheet();
    const lyr = S.layers.get(id);
    if (lyr) {
        const h = $("sheet").offsetHeight;
        const bounds = lyr.getBounds();
        const pt = S.map.latLngToContainerPoint(bounds.getCenter());
        const visible = pt.y > 60 && pt.y < innerHeight - h - 10 && pt.x > 10 && pt.x < innerWidth - 10;
        if (fit) S.map.fitBounds(bounds, { paddingTopLeft: [20, 70], paddingBottomRight: [20, h + 20], maxZoom: 20 });
        else if (!visible) S.map.panInside(bounds.getCenter(), { paddingTopLeft: [20, 70], paddingBottomRight: [20, h + 20] });
    }
}

function closeSheet() {
    const id = S.sel; S.sel = null;
    if (id) { leaving(id); restyle(id); }
    $("sheet").hidden = true;
    history.replaceState(null, "", location.pathname + location.search);
    for (const u of S.urls) URL.revokeObjectURL(u); S.urls = [];
}

// Leaving a building with photos the AI has not seen: queue a pre-fill if the setting asks for it
function leaving(id) {
    const r = S.recs.get(id);
    if (!r || r.done || !S.settings.autoAi || !S.settings.apiKey || !r.photos.length) return;
    if (r.ai && (r.ai.pending || r.ai.photosKey === r.photos.join())) return;
    queueAi(r);
}

function nextBuilding() {
    const from = S.sel ? S.byId.get(S.sel) : null;
    const at = from ? from.centroid : (S.me ? [S.me.dot.getLatLng().lat, S.me.dot.getLatLng().lng] : S.base.origin);
    let best = null, bd = Infinity;
    for (const b of S.buildings) {
        if (b.id === S.sel || statusOf(S.recs.get(b.id)) === "done") continue;
        const d = dist(at, b.centroid);
        if (d < bd) { bd = d; best = b; }
    }
    if (best) select(best.id, { fit: true }); else toast("Every building is done");
}

function renderSheet() {
    const id = S.sel, b = S.byId.get(id), r = S.recs.get(id);
    $("sheet").hidden = false;
    const kind = b ? (b.src === "osm" ? "OSM way " + id.split("/")[1] : "Overture footprint (not in OSM)") : "not on the map";
    $("s-title").textContent = (b && b.name) || (b && b.tag ? b.tag : "Building");
    const facts = [kind];
    if (b && b.levels) facts.push(`OSM: ${b.levels} levels`);
    if (b) facts.push(`${Math.round(b.area)} m²`);
    $("s-sub").textContent = facts.join(" · ");
    renderPhotos(); renderAi(); renderForm(); renderDone();
}

async function renderPhotos() {
    const id = S.sel, r = S.recs.get(id), box = $("s-photos");
    for (const u of S.urls) URL.revokeObjectURL(u); S.urls = [];
    const kids = [];
    for (const pid of (r ? r.photos : [])) {
        const p = await photos.get(pid);
        if (!p || S.sel !== id) continue;
        const u = URL.createObjectURL(p.blob); S.urls.push(u);
        kids.push(el("img", { class: "thumb", src: u, alt: "Photo", onclick: () => openViewer(pid, u) }));
    }
    if (S.sel !== id) return;
    if (kids.length < 2) {
        kids.push(el("button", { class: "add", onclick: () => $("f-camera").click() }, el("b", { text: "+" }), kids.length ? "2nd photo" : "Photo"));
        kids.push(el("button", { class: "lib", onclick: () => $("f-library").click() }, "from library"));
    }
    box.replaceChildren(...kids);
}

function renderAi() {
    const r = S.recs.get(S.sel), box = $("s-ai"), ai = (r && r.ai) || {};
    const has = r && r.photos.length;
    const kids = [];
    const btn = el("button", { class: "primary", disabled: !has || ai.pending, onclick: () => {
        if (!S.settings.apiKey) { toast("Add a Claude API key in the menu first"); $("menu").showModal(); return; }
        queueAi(recOf(S.sel, true)); renderAi();
    } }, ai.at ? "Re-run AI" : "Pre-fill with AI");
    kids.push(btn);
    if (ai.pending) kids.push(el("span", { text: navigator.onLine ? "Analysing…" : "Waiting for a connection…" }));
    else if (!has) kids.push(el("span", { class: "muted", text: "Take a photo first" }));
    if (r && !r.done && ai.unreviewed && ai.unreviewed.length) {
        kids.push(el("span", {}, el("span", { class: "badge", text: "AI" }), ` ${ai.unreviewed.length} to check`));
        kids.push(el("button", { onclick: async () => { r.ai.unreviewed = []; await save(r); renderSheet(); } }, "Accept all"));
    }
    if (ai.observations && !ai.pending) kids.push(el("div", { class: "obs", text: "AI: " + ai.observations }));
    if (ai.error && !ai.pending) kids.push(el("div", { class: "err", text: ai.error }));
    box.replaceChildren(...kids);
}

function renderDone() {
    const r = S.recs.get(S.sel), b = $("s-done");
    b.textContent = r && r.done ? "Done ✓  (tap to reopen)" : "Mark done";
    b.classList.toggle("done", !!(r && r.done));
}

// One form field changed by the surveyor: it is theirs now (no longer an unreviewed AI value)
async function setValue(key, value) {
    const r = recOf(S.sel, true);
    r.values[key] = value;
    if (r.ai && r.ai.unreviewed) r.ai.unreviewed = r.ai.unreviewed.filter(k => k !== key);
    await save(r);
    renderForm(); renderAi();
}

function renderForm() {
    const r = S.recs.get(S.sel), v = r ? { ...emptyValues(), ...r.values } : emptyValues();
    const unrev = new Set((r && !r.done && r.ai && r.ai.unreviewed) || []);
    const box = $("s-form"), scrollTop = $("s-body").scrollTop, focused = document.activeElement && document.activeElement.dataset.key;
    const across = {};
    for (const row of box.querySelectorAll(".field .chips.scroll")) across[row.parentElement.dataset.field] = row.scrollLeft;
    const out = [];
    for (const f of FIELDS) {
        if (f.showIf && !f.showIf(v)) continue;
        const cur = v[f.key];
        const head = el("div", { class: "label" }, f.label, unrev.has(f.key) ? el("span", { class: "badge", text: "AI" }) : null);
        const kids = [head];
        if (f.hint) kids.push(el("div", { class: "hint", text: f.hint }));
        if (f.type === "int") {
            const nums = [];
            for (let n = f.min; n <= f.max; n++) nums.push(el("button", { class: "chip num" + (cur === n ? " on" : ""),
                onclick: () => setValue(f.key, cur === n ? null : n) }, String(n)));
            kids.push(el("div", { class: "chips scroll" }, nums));
        } else if (f.type === "bool") {
            kids.push(el("div", { class: "chips" },
                el("button", { class: "chip" + (cur === true ? " on" : ""), onclick: () => setValue(f.key, cur === true ? null : true) }, "Yes"),
                el("button", { class: "chip" + (cur === false ? " on" : ""), onclick: () => setValue(f.key, cur === false ? null : false) }, "No")));
        } else if (f.type === "one") {
            kids.push(el("div", { class: "chips" }, f.options.map(([k, t]) =>
                el("button", { class: "chip" + (cur === k ? " on" : ""), onclick: () => setValue(f.key, cur === k ? null : k) }, t))));
        } else if (f.type === "many") {
            const set = Array.isArray(cur) ? cur : null;
            kids.push(el("div", { class: "chips" },
                el("button", { class: "chip" + (set && !set.length ? " on" : ""), onclick: () => setValue(f.key, set && !set.length ? null : []) }, "None"),
                f.options.map(([k, t]) => el("button", { class: "chip" + (set && set.includes(k) ? " on" : ""), onclick: () => {
                    const s = new Set(set || []); s.has(k) ? s.delete(k) : s.add(k);
                    setValue(f.key, s.size ? [...s].sort() : null);
                } }, t))));
        } else if (f.type === "colour") {
            kids.push(el("div", { class: "chips scroll" }, SWATCHES.map(([hex, name]) => el("button", {
                class: "swatch" + (cur === hex ? " on" : ""), style: `background:${hex}`, title: name, "aria-label": name,
                onclick: () => setValue(f.key, cur === hex ? null : hex) }))));
            const pick = el("input", { type: "color", value: cur || "#d8ccb2", "aria-label": "Pick a colour" });
            pick.addEventListener("change", () => setValue(f.key, pick.value.toLowerCase()));
            kids.push(el("div", { class: "colour-now" }, cur ? el("i", { style: `background:${cur}` }) : null,
                el("span", { text: cur ? cur + (SWATCHES.find(s => s[0] === cur) ? " · " + SWATCHES.find(s => s[0] === cur)[1] : "") : "not set" }),
                pick, cur ? el("button", { class: "ghost", onclick: () => setValue(f.key, null) }, "clear") : null));
        } else if (f.type === "text") {
            const ta = el("textarea", { rows: 2, "data-key": f.key, placeholder: f.key === "osmNote" ? "e.g. the footprint is 3 m too far north; two buildings mapped as one" : "" });
            ta.value = cur || "";
            let t = 0;
            ta.addEventListener("input", () => {
                const rr = recOf(S.sel, true);
                rr.values[f.key] = ta.value.trim() ? ta.value : null;          // in memory now, so a re-render shows it
                clearTimeout(t); t = setTimeout(() => save(rr), 400);
            });
            kids.push(ta);
        }
        out.push(el("div", { class: "field" + (unrev.has(f.key) ? " ai-unreviewed" : ""), "data-field": f.key }, kids));
    }
    box.replaceChildren(...out);
    for (const row of box.querySelectorAll(".field .chips.scroll")) {
        const k = row.parentElement.dataset.field;
        if (k in across) row.scrollLeft = across[k];
        else { const on = row.querySelector(".on"); if (on) row.scrollLeft = on.offsetLeft - 40; }
    }
    $("s-body").scrollTop = scrollTop;
    if (focused) { const ta = box.querySelector(`[data-key="${focused}"]`); if (ta) ta.focus(); }
}

// ── photos ──────────────────────────────────────────────────────────────────────────────────────────────────────
const STORE_EDGE = 2048;
async function addPhoto(file) {
    if (!file || !S.sel) return;
    const id = S.sel;
    try {
        const url = URL.createObjectURL(file);
        const img = await new Promise((resolve, reject) => { const i = new Image(); i.onload = () => resolve(i); i.onerror = () => reject(new Error("not an image this browser can read")); i.src = url; });
        const k = Math.min(1, STORE_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement("canvas");
        c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        const blob = await new Promise(resolve => c.toBlob(resolve, "image/jpeg", 0.85));
        const p = { id: uid(), building: id, blob, w: c.width, h: c.height, taken: now() };
        await photos.put(p);
        const r = recOf(id, true);
        r.photos = [...r.photos, p.id].slice(-2);
        await save(r);
        persist();
        if (S.sel === id) { renderPhotos(); renderAi(); }
    } catch (e) { toast("Photo not saved: " + e.message, 4000); }
}

function openViewer(pid, url) {
    S.viewing = pid;
    $("v-img").src = url;
    $("viewer").hidden = false;
}

// Tap on the photo: the colour under the finger (a 9 x 9 pixel average) becomes the wall colour
function sampleColour(ev) {
    const img = $("v-img"), rect = img.getBoundingClientRect();
    const k = Math.min(rect.width / img.naturalWidth, rect.height / img.naturalHeight);
    const w = img.naturalWidth * k, h = img.naturalHeight * k;
    const x = (ev.clientX - rect.left - (rect.width - w) / 2) / k, y = (ev.clientY - rect.top - (rect.height - h) / 2) / k;
    if (x < 0 || y < 0 || x >= img.naturalWidth || y >= img.naturalHeight) return;
    const c = document.createElement("canvas"); c.width = 9; c.height = 9;
    const g = c.getContext("2d"); g.drawImage(img, x - 4, y - 4, 9, 9, 0, 0, 9, 9);
    const d = g.getImageData(0, 0, 9, 9).data; let R = 0, G = 0, B = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i + 3]) { R += d[i]; G += d[i + 1]; B += d[i + 2]; n++; }
    if (!n) return;
    const hex = "#" + [R, G, B].map(v => Math.round(v / n).toString(16).padStart(2, "0")).join("");
    setValue("wallColour", hex);
    $("v-hint").replaceChildren(el("i", { style: `display:inline-block;width:14px;height:14px;border-radius:3px;vertical-align:-2px;background:${hex}` }), ` Wall colour set to ${hex}`);
}

async function deleteViewed() {
    const pid = S.viewing, r = S.recs.get(S.sel);
    if (!pid || !r || !confirm("Delete this photo?")) return;
    await photos.remove(pid);
    r.photos = r.photos.filter(p => p !== pid);
    await save(r);
    $("viewer").hidden = true; S.viewing = null;
    renderPhotos(); renderAi();
}

// ── AI pre-fill queue (runs when online; survives reloads, it lives in the records) ─────────────────────────────
async function queueAi(r) {
    r.ai = { ...(r.ai || {}), pending: true, requested: now(), error: null };
    await save(r); net();
    runQueue();
}

async function runQueue() {
    if (S.aiRunning || !navigator.onLine || !S.settings.apiKey) return;
    const queue = [...S.recs.values()].filter(r => r.ai && r.ai.pending).sort((a, b) => (a.ai.requested < b.ai.requested ? -1 : 1));
    if (!queue.length) return;
    S.aiRunning = true;
    try {
        for (const r of queue) {
            if (!r.photos.length) { r.ai.pending = false; await save(r); continue; }
            try {
                const images = [];
                for (const pid of r.photos) { const p = await photos.get(pid); if (p) images.push(await AI.toApiImage(p.blob)); }
                const res = await AI.analyse({ apiKey: S.settings.apiKey, model: S.settings.model, buildingId: r.id, images });
                applyAi(r, res);
            } catch (e) {
                console.warn("AI", r.id, e);
                if (AI.retryable(e)) { r.ai.error = AI.describe(e); await save(r); if (S.sel === r.id) renderAi(); break; }
                r.ai.pending = false; r.ai.error = AI.describe(e);
            }
            await save(r);
            if (S.sel === r.id) { renderAi(); renderForm(); }
            net();
        }
    } finally { S.aiRunning = false; net(); }
}

// The model's answer fills only the fields the surveyor has not set; those stay marked until checked
function applyAi(r, res) {
    const filled = [];
    if (!r.done) for (const k of AI_FIELDS) {
        if ((r.values[k] === null || r.values[k] === undefined) && res.values[k] !== null) { r.values[k] = res.values[k]; filled.push(k); }
    }
    const usage = r.ai.usage || { input: 0, output: 0 };
    r.ai = { pending: false, at: now(), model: res.model, observations: res.observations, suggested: res.values, error: null,
             photosKey: r.photos.join(), unreviewed: [...new Set([...(r.ai.unreviewed || []), ...filled])],
             usage: { input: usage.input + res.usage.input, output: usage.output + res.usage.output } };
    if (S.sel === r.id) toast(filled.length ? `AI filled ${filled.length} field${filled.length > 1 ? "s" : ""}: check the purple ones` : "AI had nothing to add");
}

// ── export / import ─────────────────────────────────────────────────────────────────────────────────────────────
function exportFile() {
    const data = buildExport([...S.recs.values()], S.byId, S.base.frame, S.base.credits);
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
    const text = JSON.stringify(data, null, 1) + "\n";
    return { data, file: new File([text], `mangwon-survey-${stamp}.json`, { type: "application/json" }) };
}

async function shareExport() {
    const { data, file } = exportFile();
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: file.name }); exportInfo(data, "shared"); return; }
        catch (e) { if (e.name === "AbortError") return; }
    }
    downloadExport();
}

function downloadExport() {
    const { data, file } = exportFile();
    const a = el("a", { href: URL.createObjectURL(file), download: file.name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    exportInfo(data, "downloaded");
}

function exportInfo(data, how) {
    $("m-export-info").textContent = `${how}: ${data.counts.total} buildings, ${data.counts.confirmed} confirmed`;
}

async function importFile(file) {
    try {
        const list = parseExport(JSON.parse(await file.text()));
        let n = 0;
        for (const e of list) {
            const r = recOf(e.id, true);
            if (r.updated && e.updated && r.updated > e.updated && statusOf(r) !== "none") continue;   // ours is newer
            r.values = e.values; r.done = e.done; r.centroid = r.centroid || e.centroid; r.src = r.src || e.src;
            r.ai = { ...(r.ai || {}), unreviewed: e.unreviewed };
            r.updated = e.updated || now();
            await records.put(r);
            restyle(r.id); n++;
        }
        progress(); toast(`Imported ${n} buildings`);
        if (S.sel) renderSheet();
        menuInfo();
    } catch (e) { toast("Import failed: " + e.message, 4000); }
}

// ── footprints: the bundled set, or a fresh one from OSM (Overpass) ──────────────────────────────────────────────
async function refreshFootprints() {
    const [[s, w], [n, e]] = S.base.frame;
    const q = `[out:json][timeout:60];way["building"](${s},${w},${n},${e});out geom tags;`;
    $("m-refresh").disabled = true; $("m-fp-info").textContent = "Asking OpenStreetMap…";
    try {
        let res = null, last = null;
        for (const url of OVERPASS) {
            try { const r = await fetch(url, { method: "POST", body: new URLSearchParams({ data: q }) }); if (r.ok) { res = await r.json(); break; } last = new Error("HTTP " + r.status); }
            catch (err) { last = err; }
        }
        if (!res) throw last || new Error("no Overpass server answered");
        const inFrame = ([la, lo]) => la >= s && la <= n && lo >= w && lo <= e;
        const osm = [];
        for (const x of res.elements) {
            if (x.type !== "way" || !x.geometry || x.geometry.length < 4) continue;
            const ring = x.geometry.map(g => [+g.lat.toFixed(7), +g.lon.toFixed(7)]), t = x.tags || {};
            if (!inFrame(centroidOf(ring)) || areaOf(ring) < 12) continue;
            const b = { id: "way/" + x.id, src: "osm", ring };
            const lv = parseInt(t["building:levels"], 10); if (lv > 0) b.levels = lv;
            if (t.building && t.building !== "yes") b.tag = t.building;
            if (t.name) b.name = t.name;
            osm.push(b);
        }
        if (!osm.length) throw new Error("no buildings came back");
        const ovt = S.base.buildings.filter(b => b.src === "overture" && !osm.some(o => inside(centroidOf(b.ring), o.ring)));
        const all = [...osm, ...ovt].sort((a, b) => (a.id < b.id ? -1 : 1));
        const before = new Set(S.buildings.map(b => b.id));
        S.footprints = { fetched: now(), buildings: all };
        await meta.set("footprints", S.footprints);
        setBuildings(all); drawBuildings(); progress();
        const added = all.filter(b => !before.has(b.id)).length, gone = [...before].filter(id => !S.byId.has(id)).length;
        toast(`Footprints updated: ${all.length} (${added} new, ${gone} gone)`, 4000);
        if (S.sel && !S.byId.has(S.sel)) closeSheet();
    } catch (err) { toast("Update failed: " + err.message, 4000); }
    $("m-refresh").disabled = false; menuInfo();
}

async function useBundled() {
    S.footprints = null; await meta.remove("footprints");
    setBuildings(S.base.buildings); drawBuildings(); progress(); menuInfo();
    toast("Using the bundled footprints");
}

// ── the menu ────────────────────────────────────────────────────────────────────────────────────────────────────
async function menuInfo() {
    const recs = [...S.recs.values()];
    const done = recs.filter(r => r.done).length, any = recs.filter(r => statusOf(r) !== "none").length;
    $("m-export-info").textContent = `${any} buildings with data, ${done} marked done`;
    const tok = recs.reduce((a, r) => { const u = r.ai && r.ai.usage; if (u) { a.i += u.input; a.o += u.output; a.n++; } return a; }, { i: 0, o: 0, n: 0 });
    $("m-ai-info").textContent = tok.n ? `Used so far: ${tok.n} buildings, ${tok.i.toLocaleString()} input and ${tok.o.toLocaleString()} output tokens.` : "";
    $("m-fp-info").textContent = S.footprints
        ? `${S.buildings.length} footprints from OSM, fetched ${S.footprints.fetched.slice(0, 16).replace("T", " ")} (the generator still uses its own bake until it is re-run)`
        : `${S.buildings.length} footprints: the set the slice generator uses`;
    $("m-bundled").hidden = !S.footprints;
    const orphans = recs.filter(r => !S.byId.has(r.id) && statusOf(r) !== "none");
    $("m-orphans").replaceChildren(...(orphans.length ? [el("p", { class: "muted", text: `${orphans.length} surveyed buildings are not on this map (their footprint changed); they are still exported:` }),
        ...orphans.map(r => el("button", { onclick: () => { $("menu").close(); if (r.centroid) S.map.setView(r.centroid, 20); } }, r.id))] : []));
    const est = await usage(), nPhotos = await photos.count();
    const persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : false;
    $("m-storage").textContent = `${nPhotos} photos` + (est ? `, ${(est.usage / 1048576).toFixed(1)} MB used` : "") + (persisted ? ", kept by the browser" : "");
    $("m-credits").replaceChildren(...S.base.credits.map(c => el("div", { text: c })), el("div", { text: "Map: Leaflet (BSD-2-Clause). AI pre-fill: Claude API." }));
}

async function saveSettings() {
    S.settings.apiKey = $("m-key").value.trim();
    S.settings.model = $("m-model").value.trim() || AI.DEFAULT_MODEL;
    S.settings.autoAi = $("m-auto").checked;
    const tiles = $("m-tiles").checked;
    if (tiles !== S.settings.tiles) {
        S.settings.tiles = tiles;
        if (tiles) S.tiles.addTo(S.map); else S.tiles.remove();
        S.streets.eachLayer(l => l.setStyle({ opacity: tiles ? 0.35 : 0.95 }));
    }
    await meta.set("settings", S.settings);
    runQueue();
}

function bindUi() {
    // the map's credits ride above the sheet: its height (0 when closed) as a CSS variable
    const sheet = $("sheet");
    new ResizeObserver(() => document.body.style.setProperty("--sheet-h", (sheet.hidden ? 0 : sheet.offsetHeight) + "px")).observe(sheet);
    $("locate").onclick = () => locate();
    $("menu-open").onclick = () => {
        $("m-key").value = S.settings.apiKey; $("m-model").value = S.settings.model;
        $("m-auto").checked = S.settings.autoAi; $("m-tiles").checked = S.settings.tiles;
        menuInfo(); $("menu").showModal();
    };
    for (const id of ["m-key", "m-model", "m-auto", "m-tiles"]) $(id).addEventListener("change", saveSettings);
    $("m-share").onclick = shareExport;
    $("m-download").onclick = downloadExport;
    $("m-import").onchange = ev => { const f = ev.target.files[0]; ev.target.value = ""; if (f) importFile(f); };
    $("m-refresh").onclick = refreshFootprints;
    $("m-bundled").onclick = useBundled;
    $("s-close").onclick = closeSheet;
    $("s-next").onclick = nextBuilding;
    $("s-done").onclick = async () => {
        const r = recOf(S.sel, true);
        r.done = !r.done;
        if (r.done && r.ai) r.ai.unreviewed = [];
        await save(r); renderSheet();
        if (r.done) toast("Done. Next › goes to the nearest building not done yet");
    };
    for (const id of ["f-camera", "f-library"]) $(id).onchange = ev => { const f = ev.target.files[0]; ev.target.value = ""; addPhoto(f); };
    $("v-img").onclick = sampleColour;
    $("v-close").onclick = () => { $("viewer").hidden = true; S.viewing = null; $("v-hint").textContent = "Tap the wall to sample its colour"; };
    $("v-delete").onclick = deleteViewed;
}

// For test/run.js (and the console): read-only handles on the state and the export
window.__survey = { S, select, closeSheet, runQueue, exportData: () => exportFile().data, statusOf };

boot().catch(e => { console.error(e); $("progress").textContent = "Could not start: " + e.message; });
