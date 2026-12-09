// Everything the survey keeps, in the phone's IndexedDB: records (one per building), photos (JPEG blobs, never
// uploaded anywhere but to the Claude API when asked) and meta (settings, footprints fetched from OSM).

const DB = "mangwon-survey", VERSION = 1;
let dbp = null;

function db() {
    if (!dbp) dbp = new Promise((resolve, reject) => {
        const r = indexedDB.open(DB, VERSION);
        r.onupgradeneeded = () => {
            const d = r.result;
            if (!d.objectStoreNames.contains("records")) d.createObjectStore("records", { keyPath: "id" });
            if (!d.objectStoreNames.contains("photos")) d.createObjectStore("photos", { keyPath: "id" }).createIndex("building", "building");
            if (!d.objectStoreNames.contains("meta")) d.createObjectStore("meta");
        };
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
    });
    return dbp;
}

const done = req => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });

async function tx(store, mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
        const t = d.transaction(store, mode);
        let out;
        Promise.resolve(fn(t.objectStore(store))).then(v => { out = v; }, reject);
        t.oncomplete = () => resolve(out);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error || new Error("transaction aborted"));
    });
}

export const records = {
    all: () => tx("records", "readonly", s => done(s.getAll())),
    get: id => tx("records", "readonly", s => done(s.get(id))),
    put: rec => tx("records", "readwrite", s => { s.put(rec); }),
    remove: id => tx("records", "readwrite", s => { s.delete(id); }),
};

export const photos = {
    get: id => tx("photos", "readonly", s => done(s.get(id))),
    put: p => tx("photos", "readwrite", s => { s.put(p); }),
    remove: id => tx("photos", "readwrite", s => { s.delete(id); }),
    count: () => tx("photos", "readonly", s => done(s.count())),
};

export const meta = {
    get: key => tx("meta", "readonly", s => done(s.get(key))),
    set: (key, v) => tx("meta", "readwrite", s => { s.put(v, key); }),
    remove: key => tx("meta", "readwrite", s => { s.delete(key); }),
};

// Ask the browser not to evict our data under storage pressure (granted silently on an installed home-screen app)
export async function persist() {
    try { return navigator.storage && navigator.storage.persist ? await navigator.storage.persist() : false; }
    catch (e) { return false; }
}

export async function usage() {
    try { return navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null; }
    catch (e) { return null; }
}
