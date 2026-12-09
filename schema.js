// The survey's fields: one list drives the form, the AI's answer schema and the export.
// A value of null means "not surveyed"; for the multi-choice fields an empty list means "none".
// The option keys are the export's values (docs: ../README.md, "Export format"); change them only with a new FORMAT_VERSION.

export const FORMAT = "mangwon-survey";
export const FORMAT_VERSION = 1;

export const FIELDS = [
    { key: "floors", label: "Floors", type: "int", min: 1, max: 30,
      hint: "Storeys above ground, the ground floor and a piloti floor included; a semi-basement is not one" },
    { key: "banjiha", label: "Semi-basement (반지하)", type: "bool" },
    { key: "wallMaterial", label: "Wall material", type: "one", options: [
        ["brick", "Brick"], ["render", "Render / paint"], ["tile", "Ceramic tile"], ["stone", "Stone panels"],
        ["glass", "Glass curtain wall"], ["metal", "Metal panels"], ["concrete", "Bare concrete"], ["other", "Other"]] },
    { key: "wallColour", label: "Wall colour", type: "colour",
      hint: "Tap a swatch, pick any colour, or tap a photo to sample it" },
    { key: "groundFloor", label: "Ground floor (street side)", type: "one", options: [
        ["shop", "Shop"], ["piloti", "Piloti parking"], ["entrance", "Entrance"], ["wall", "Wall"]] },
    { key: "windows", label: "Window style", type: "one", options: [
        ["punched", "Single windows"], ["strip", "Horizontal strips"], ["glass", "Full glass"],
        ["barred", "Barred (방범창)"], ["few", "Few or none"]] },
    { key: "balconies", label: "Balconies", type: "one", options: [
        ["none", "None"], ["open", "Open, railings"], ["enclosed", "Enclosed, glazed"], ["mixed", "Mixed"]] },
    { key: "roof", label: "Roof", type: "one", options: [
        ["flat", "Flat"], ["stepped", "Stepped"], ["slanted", "Slanted"]] },
    { key: "rooftop", label: "Rooftop structures", type: "many", options: [
        ["stair", "Stair tower (계단실)"], ["room", "Rooftop room (옥탑방)"], ["tank", "Water tank"], ["other", "Other"]] },
    { key: "signTypes", label: "Sign types", type: "many", options: [
        ["fascia", "Fascia band"], ["projecting", "Projecting / vertical"], ["window", "Window lettering"],
        ["rooftop", "Rooftop sign"], ["banner", "Banner"], ["standing", "Standing / A-board"]] },
    { key: "signFloors", label: "Floors with signs", type: "int", min: 0, max: 30 },
    { key: "osmWrong", label: "Footprint or position wrong in OSM", type: "bool" },
    { key: "osmNote", label: "What is wrong", type: "text", showIf: v => v.osmWrong === true },
    { key: "note", label: "Note", type: "text" },
];
export const FIELD = Object.fromEntries(FIELDS.map(f => [f.key, f]));

// The fields the AI may fill from photos (not the OSM flag or the notes)
export const AI_FIELDS = ["floors", "banjiha", "wallMaterial", "wallColour", "groundFloor", "windows", "balconies",
    "roof", "rooftop", "signTypes", "signFloors"];

// Swatches: the generator's brick colours (TownColors.Brick) first, then façade tones seen on Mangwon's streets
export const SWATCHES = [
    ["#9a4a36", "red brick"], ["#7d5139", "brown brick"], ["#5f3b2f", "dark brick"], ["#b58a60", "tan brick"],
    ["#d8ccb2", "cream"], ["#efede6", "white"], ["#c9c7c0", "light grey"], ["#8e8c86", "grey"], ["#4a4a48", "charcoal"],
    ["#e0cdb0", "beige"], ["#d9c2b6", "pink"], ["#c4cbc0", "pale green"], ["#a9b9c8", "pale blue"], ["#8c6c52", "brown tile"],
];

export const emptyValues = () => Object.fromEntries(FIELDS.map(f => [f.key, null]));

// A record's state on the map: "none" (nothing yet), "started", "ai" (AI values not yet reviewed), "done"
export function statusOf(rec) {
    if (!rec) return "none";
    if (rec.done) return "done";
    if ((rec.ai && rec.ai.unreviewed && rec.ai.unreviewed.length) || (rec.ai && rec.ai.pending)) return "ai";
    const any = Object.values(rec.values || {}).some(v => v !== null && v !== "") || (rec.photos || []).length;
    return any ? "started" : "none";
}

function sortedKeys(o) {
    return Object.fromEntries(Object.keys(o).sort().map(k => [k, o[k]]));
}

// One building's export entry: parameters only, never photos
export function exportEntry(rec, building) {
    const v = { ...emptyValues(), ...rec.values };
    return {
        status: rec.done ? "confirmed" : "unconfirmed",
        updated: rec.updated,
        source: building ? building.src : (rec.src || null),
        centroid: rec.centroid || null,
        floors: v.floors,
        banjiha: v.banjiha,
        wall: { material: v.wallMaterial, colour: v.wallColour },
        groundFloor: v.groundFloor,
        windows: v.windows,
        balconies: v.balconies,
        roof: { type: v.roof, structures: v.rooftop },
        signs: { types: v.signTypes, floors: v.signFloors },
        osm: { wrong: v.osmWrong === true, note: v.osmNote || "" },
        note: v.note || "",
        photos: (rec.photos || []).length,
        ai: { used: !!(rec.ai && rec.ai.at), model: (rec.ai && rec.ai.model) || null,
              unreviewed: rec.done ? [] : ((rec.ai && rec.ai.unreviewed) || []).slice().sort() },
        onMap: !!building,
    };
}

export function buildExport(records, buildingsById, frame, credits) {
    const out = {};
    for (const rec of records.slice().sort((a, b) => a.id < b.id ? -1 : 1)) {
        if (statusOf(rec) === "none") continue;
        out[rec.id] = exportEntry(rec, buildingsById.get(rec.id));
    }
    return {
        format: FORMAT, version: FORMAT_VERSION, exported: new Date().toISOString(),
        about: "Mangwon slice building survey (tools/survey). Keys: way/<OSM way id> or overture/<Overture id>; "
             + "null = not surveyed, [] = none. Parameters only: the photos stay on the phone.",
        credits, frame,
        counts: sortedKeys({ total: Object.keys(out).length,
            confirmed: Object.values(out).filter(e => e.status === "confirmed").length }),
        buildings: out,
    };
}

// Reads an export back into record values (Import, e.g. on a new phone): returns [{id, values, done, updated, centroid}]
export function parseExport(json) {
    if (!json || json.format !== FORMAT) throw new Error("not a " + FORMAT + " file");
    if (json.version > FORMAT_VERSION) throw new Error("made by a newer app (version " + json.version + ")");
    return Object.entries(json.buildings || {}).map(([id, e]) => ({
        id, done: e.status === "confirmed", updated: e.updated, centroid: e.centroid, src: e.source,
        values: { ...emptyValues(), floors: e.floors, banjiha: e.banjiha,
            wallMaterial: e.wall && e.wall.material, wallColour: e.wall && e.wall.colour,
            groundFloor: e.groundFloor, windows: e.windows, balconies: e.balconies,
            roof: e.roof && e.roof.type, rooftop: e.roof && e.roof.structures,
            signTypes: e.signs && e.signs.types, signFloors: e.signs && e.signs.floors,
            osmWrong: e.osm ? e.osm.wrong : null, osmNote: (e.osm && e.osm.note) || null, note: e.note || null },
        unreviewed: (e.ai && e.ai.unreviewed) || [],
    }));
}
