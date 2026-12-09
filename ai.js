// Pre-fills a building's form from its photos with the Claude API (a cheap model, Claude Haiku 5.5 by default).
// The SDK is loaded only when first needed. The request goes straight from the phone to api.anthropic.com with the
// key from Settings (kept on this phone only); the surveyor confirms or corrects every answer.

import { FIELD, AI_FIELDS } from "./schema.js";

export const DEFAULT_MODEL = "claude-haiku-5-5";
const MAX_EDGE = 1568;              // the API's own long-edge limit: bigger images are downscaled server-side anyway

let lib = null;
const load = async () => lib || (lib = await import("./vendor/anthropic.js"));

const SYSTEM = `You look at street photos of one building in Mangwon-dong, Seoul, and fill in a survey that a game's \
building generator reads. Describe only the building the photos centre on; ignore its neighbours. Answer null for \
anything you cannot see or cannot judge with reasonable confidence: the surveyor checks every answer on site.

Field guide:
- floors: storeys above ground, counting the ground floor and a piloti (open parking) floor. A semi-basement \
(반지하, windows at pavement level) is not counted: set banjiha true instead. Count the window rows carefully. A \
rooftop room or stair tower is not a floor.
- wallMaterial: the main street façade. brick (exposed brick), render (painted render, 드라이비트 insulation \
finish, painted concrete), tile (ceramic façade tiles), stone (granite or stone panels), glass (curtain wall), \
metal (aluminium or composite panels), concrete (bare exposed concrete), other.
- wallColour: the main façade's colour as #rrggbb, as it would look in daylight (allow for shade and white balance).
- groundFloor: what fills most of the street side of the ground floor. shop (shopfronts), piloti (open parking \
under the building, on columns), entrance (a lobby or residential door with little else), wall (blank wall, gate \
or fence).
- windows: punched (separate windows in a wall), strip (continuous horizontal bands), glass (full glass façade), \
barred (most windows behind security bars, 방범창), few (few or no windows on the visible sides).
- balconies: none; open (open balconies with railings); enclosed (balconies glazed in, the usual Korean \
샷시 balcony); mixed.
- roof: flat; stepped (upper floors set back in terraces, often on the north side for the daylight rule); slanted \
(sloped roof planes, including the slanted top floors of villas).
- rooftop: structures on the roof. stair (stair tower, 계단실), room (rooftop room, 옥탑방), tank (water tank), \
other. An empty list if the roof is visible and bare; null if the roof cannot be seen.
- signTypes: fascia (signboard band over shopfronts), projecting (signs sticking out from the wall, vertical ones \
included), window (lettering on upper-floor windows), rooftop (a sign on the roof), banner (cloth or vinyl \
banner), standing (an A-board or standing sign on the pavement). An empty list if there are none.
- signFloors: how many floors carry signs (0 if none).
- observations: one or two short sentences on what you were unsure about.`;

function schema() {
    const { object, string, number, boolean, array, nullable, zenum } = lib;
    const one = k => nullable(zenum(FIELD[k].options.map(o => o[0])));
    const many = k => nullable(array(zenum(FIELD[k].options.map(o => o[0]))));
    return object({
        // real bounds: the SDK moves them into the schema's description, which the model reads
        floors: nullable(number().int().min(1).max(30)), banjiha: nullable(boolean()),
        wallMaterial: one("wallMaterial"), wallColour: nullable(string()),
        groundFloor: one("groundFloor"), windows: one("windows"), balconies: one("balconies"), roof: one("roof"),
        rooftop: many("rooftop"), signTypes: many("signTypes"), signFloors: nullable(number().int().min(0).max(30)),
        observations: string(),
    });
}

// A photo blob as base64 JPEG, no longer than MAX_EDGE on its long side
export async function toApiImage(blob) {
    const url = URL.createObjectURL(blob);
    try {
        const img = await new Promise((resolve, reject) => {
            const i = new Image(); i.onload = () => resolve(i); i.onerror = () => reject(new Error("photo would not load")); i.src = url;
        });
        const k = Math.min(1, MAX_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement("canvas");
        c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        const out = await new Promise(resolve => c.toBlob(resolve, "image/jpeg", 0.8));
        const data = await new Promise((resolve, reject) => {
            const r = new FileReader(); r.onload = () => resolve(String(r.result).split(",")[1]); r.onerror = () => reject(r.error);
            r.readAsDataURL(out);
        });
        return data;
    } finally { URL.revokeObjectURL(url); }
}

const HEX = /^#[0-9a-f]{6}$/i;

// Clean the model's answer: only known fields, a valid colour, sane counts
function clean(p) {
    const v = {};
    for (const k of AI_FIELDS) v[k] = p[k] === undefined ? null : p[k];
    if (v.wallColour !== null) v.wallColour = HEX.test(v.wallColour) ? v.wallColour.toLowerCase() : null;
    if (v.floors !== null && (v.floors < 1 || v.floors > 30)) v.floors = null;
    if (v.signFloors !== null && (v.signFloors < 0 || v.signFloors > 30)) v.signFloors = null;
    for (const k of ["rooftop", "signTypes"]) if (Array.isArray(v[k])) v[k] = [...new Set(v[k])].sort();
    return v;
}

// An error the queue should retry later (offline, rate-limited, the API busy), as opposed to one it should report
export function retryable(err) {
    if (!lib) return true;
    const A = lib.Anthropic;
    return err instanceof A.APIConnectionError || err instanceof A.RateLimitError || err instanceof A.InternalServerError
        || (err instanceof A.APIError && (err.status === 529 || err.status === 503));
}

export function describe(err) {
    if (!lib) return String(err && err.message || err);
    const A = lib.Anthropic;
    if (err instanceof A.AuthenticationError) return "The API key was refused: check it in Settings";
    if (err instanceof A.PermissionDeniedError) return "This API key may not use that model";
    if (err instanceof A.NotFoundError) return "Unknown model: check it in Settings";
    if (err instanceof A.RateLimitError) return "Rate-limited: will retry";
    if (err instanceof A.BadRequestError) return "Request refused: " + err.message;
    if (err instanceof A.APIConnectionError) return "No connection: will retry when online";
    if (err instanceof A.APIError) return `API error ${err.status}: ${err.message}`;
    return String(err && err.message || err);
}

// Asks the model about one building. images: base64 JPEGs (1-2). Returns { values, observations, usage, model }.
export async function analyse({ apiKey, model, buildingId, images }) {
    await load();
    const client = new lib.Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 2, timeout: 60_000 });
    const content = [];
    images.forEach((data, i) => {
        content.push({ type: "text", text: `Photo ${i + 1} of ${images.length}:` });
        content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } });
    });
    content.push({ type: "text", text: `Fill in the survey for this building (map id ${buildingId}).` });
    const res = await client.messages.parse({
        model: model || DEFAULT_MODEL,
        max_tokens: 4000,
        system: SYSTEM,
        output_config: { effort: "low", format: lib.zodOutputFormat(schema()) },
        messages: [{ role: "user", content }],
    });
    if (res.stop_reason === "refusal") throw new Error("The model declined to answer" + (res.stop_details && res.stop_details.explanation ? ": " + res.stop_details.explanation : ""));
    if (res.stop_reason === "max_tokens") throw new Error("The answer was cut off (max_tokens)");
    if (!res.parsed_output) throw new Error("The answer did not match the form");
    return { values: clean(res.parsed_output), observations: String(res.parsed_output.observations || "").slice(0, 400),
             usage: { input: res.usage.input_tokens, output: res.usage.output_tokens }, model: res.model };
}
