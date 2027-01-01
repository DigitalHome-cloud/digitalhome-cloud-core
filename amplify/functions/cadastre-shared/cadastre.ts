/**
 * The French cadastre for a home's site plan (darkfactory ADR 0035): the
 * parcels and building outlines around an address, from the state's own open
 * services (Géoplateforme: the address base and Parcellaire Express, Licence
 * Ouverte 2.0), and the chosen ones as spatial ops.
 *
 * Code, not a language model, carries the coordinates: a person or a chat
 * only names the parcels and buildings, and they are read here once more.
 * Another country's cadastre is another module with the same result.
 */
import type { Frame, Op, Point, SpaceNode, Tree } from "../spatial-shared/spatial";
import { toPlan } from "../spatial-shared/spatial";

const ADDRESS = "https://data.geopf.fr/geocodage/search";
const WFS = "https://data.geopf.fr/wfs/ows";
const PARCEL = "CADASTRALPARCELS.PARCELLAIRE_EXPRESS:parcelle";
const BUILDING = "CADASTRALPARCELS.PARCELLAIRE_EXPRESS:batiment";
export const SOURCE = "https://geoservices.ign.fr/parcellaire-express-pci";
export const CREDIT = "DGFiP / IGN, Parcellaire Express (PCI), Licence Ouverte 2.0";
const LIMIT = { radius: 300, parcels: 20, buildings: 20, features: 400, corners: 64 };

/** What the person can put right; its message is shown as it is. */
export class CadastreRefused extends Error {}

export type GetJson = (url: string) => Promise<any>;
const getJson: GetJson = async (url) => {
  let r: Response;
  try { r = await fetch(url, { signal: AbortSignal.timeout(9000), headers: { accept: "application/json" } }); } catch { throw new CadastreRefused("The French cadastre service does not answer just now. Try again in a moment."); }
  if (!r.ok) throw new CadastreRefused(`The French cadastre service answered ${r.status}. Try again in a moment.`);
  try { return await r.json(); } catch { throw new CadastreRefused("The French cadastre service gave an answer that could not be read. Try again in a moment."); }
};

/* -- geometry --------------------------------------------------------------- */

const M_PER_DEG = 111_319.49;           // along a meridian, near enough for a plot
/** A north-aligned plan, in metres with y down, whose [0, 0] is at lon/lat. */
export const frameAt = (lon: number, lat: number): Frame => ({ lon, lat, perX: 1 / (M_PER_DEG * Math.cos((lat * Math.PI) / 180)), perY: -1 / M_PER_DEG });

type Ring = Point[];
/** The polygons of a GeoJSON Polygon or MultiPolygon, each its rings. */
const polygons = (g: any): Ring[][] => (g?.type === "Polygon" ? [g.coordinates] : g?.type === "MultiPolygon" ? g.coordinates : []);
const shoelace = (p: Point[]) => Math.abs(p.reduce((s, [x, y], i) => { const n = p[(i + 1) % p.length]; return s + x * n[1] - n[0] * y; }, 0) / 2);
const open = (r: Point[]): Point[] => (r.length > 1 && r[0][0] === r[r.length - 1][0] && r[0][1] === r[r.length - 1][1] ? r.slice(0, -1) : r);
const middle = (p: Point[]): Point => {
  let a = 0, x = 0, y = 0;
  p.forEach(([px, py], i) => { const [qx, qy] = p[(i + 1) % p.length], c = px * qy - qx * py; a += c; x += (px + qx) * c; y += (py + qy) * c; });
  return a ? [x / (3 * a), y / (3 * a)] : p[0];
};
const inside = ([x, y]: Point, p: Point[]) => {
  let on = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [xi, yi] = p[i], [xj, yj] = p[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) on = !on;
  }
  return on;
};
/** How far p is from the segment a–b. */
const off = (p: Point, a: Point, b: Point) => {
  const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
};
const peucker = (p: Point[], tol: number): Point[] => {
  if (p.length < 3) return p;
  let far = 0, at = 0;
  for (let i = 1; i < p.length - 1; i++) { const d = off(p[i], p[0], p[p.length - 1]); if (d > far) { far = d; at = i; } }
  return far <= tol ? [p[0], p[p.length - 1]] : [...peucker(p.slice(0, at + 1), tol).slice(0, -1), ...peucker(p.slice(at), tol)];
};
/** A closed outline with the corners that matter: 5 cm, more only when it has too many for a plan. */
export function simplify(points: Point[], max = LIMIT.corners): Point[] {
  const p = open(points);
  if (p.length < 4) return p;
  // split at the corner farthest from the first, so both halves keep their ends
  let k = 1;
  p.forEach((q, i) => { if (Math.hypot(q[0] - p[0][0], q[1] - p[0][1]) > Math.hypot(p[k][0] - p[0][0], p[k][1] - p[0][1])) k = i; });
  for (let tol = 0.05; ; tol *= 1.5) {
    const out = [...peucker(p.slice(0, k + 1), tol).slice(0, -1), ...peucker([...p.slice(k), p[0]], tol).slice(0, -1)];
    if (out.length < 3) return p.slice(0, max);
    if (out.length <= max) return out;
  }
}

/* -- the services ----------------------------------------------------------- */

interface Parcel { ref: string; section: string; number: string; commune: string; m2: number; geometry: any }
interface Footprint { id: string; light: boolean; geometry: any }
const url = (base: string, q: Record<string, string>) => `${base}?${new URLSearchParams(q)}`;
const wfs = async (get: GetJson, type: string, q: Record<string, string>): Promise<any[]> => {
  const r = await get(url(WFS, { SERVICE: "WFS", VERSION: "2.0.0", REQUEST: "GetFeature", TYPENAMES: type, OUTPUTFORMAT: "application/json", SRSNAME: "EPSG:4326", COUNT: String(LIMIT.features), ...q }));
  return Array.isArray(r?.features) ? r.features.filter((f: any) => polygons(f?.geometry).length) : [];
};
const parcelOf = (f: any): Parcel => ({
  ref: String(f.properties?.idu ?? ""), section: String(f.properties?.section ?? "").replace(/^0+/, ""), number: String(f.properties?.numero ?? "").replace(/^0+/, ""),
  commune: String(f.properties?.nom_com ?? ""), m2: Number(f.properties?.contenance) || 0, geometry: f.geometry,
});
const footprintOf = (f: any): Footprint => ({ id: String(f.id ?? ""), light: /l[ée]g[eè]r/i.test(String(f.properties?.type ?? "")), geometry: f.geometry });
/** The largest outer ring, in metres on the plan. */
const outline = (geometry: any, f: Frame): Point[] => polygons(geometry).map((p) => open(p[0]).map((q) => toPlan(f, q)))
  .reduce((a, b) => (shoelace(b) > shoelace(a) ? b : a), [] as Point[]);

export interface Found {
  /** The middle: [0, 0] of the outlines, and where it is on the map. */
  place: { label: string; /** 0–1, how sure the address base is. */ score: number; lon: number; lat: number };
  radius: number; credit: string; /** More was there than one answer holds. */ cut: boolean;
  /** The commune has this number more than once, under these prefixes (nearest first): "818 AB 123" names one. */
  prefixes?: string[];
  parcels: Array<{ ref: string; name: string; commune: string; m2: number; outlines: Point[][]; /** The one at the address. */ here?: true; /** Already in this configuration. */ kept?: true }>;
  buildings: Array<{ id: string; m2: number; outline: Point[]; /** The parcel it stands on. */ parcel?: string; light?: true }>;
}
const r2 = (v: number) => Math.round(v * 100) / 100 + 0;     // + 0: no -0
const round = (p: Point[]): Point[] => p.map(([x, y]) => [r2(x), r2(y)]);

/**
 * What the cadastre has around a point (`at`, lon and lat), an address, or a
 * parcel of its commune ("AB 123"), in metres from there, y down, north up.
 */
export async function search(q: { address: string; /** Keeps the address in its own commune. */ postcode?: string; at?: Point; parcel?: string; radius?: number; kept?: string[] }, get: GetJson = getJson): Promise<Found> {
  const address = String(q.address ?? "").trim().slice(0, 200);
  if (q.at && !(q.at.length === 2 && q.at.every(Number.isFinite) && Math.abs(q.at[0]) <= 180 && Math.abs(q.at[1]) <= 85)) throw new CadastreRefused("That is not a place on the map.");
  if (!q.at && address.length < 3) throw new CadastreRefused("An address is needed to look in the cadastre.");
  const radius = Math.max(30, Math.min(LIMIT.radius, Number(q.radius) || 75));
  const ask = async (more: Record<string, string>) => (await get(url(ADDRESS, { q: address, limit: "1", ...more })))?.features?.[0];
  const hit = q.at ? { geometry: { coordinates: q.at }, properties: { label: address, score: 1 } } as any
    : (/^\d{5}$/.test(q.postcode ?? "") && (await ask({ postcode: q.postcode! }))) || (await ask({}));
  if (!hit?.geometry?.coordinates) throw new CadastreRefused("The French address base does not know this address. Try the street and the commune, or the commune alone with a parcel number.");
  let [lon, lat] = hit.geometry.coordinates as Point;
  const near = frameAt(lon, lat);
  let named = "", prefixes: string[] = [];
  if (!q.at && q.parcel?.trim()) {
    const m = /^(?:(\d{3})\s*)?([0-9]?[A-Za-z]{1,2})\s*[-–/ ]?\s*(\d{1,4})$/.exec(q.parcel.trim());
    if (!m) throw new CadastreRefused("A parcel is its section and number, e.g. AB 123.");
    const filter = `code_insee='${String(hit.properties?.citycode ?? "").replace(/\W/g, "")}' AND section='${m[2].toUpperCase().padStart(2, "0")}' AND numero='${m[3].padStart(4, "0")}'${m[1] ? ` AND com_abs='${m[1]}'` : ""}`;
    const all = (await wfs(get, PARCEL, { CQL_FILTER: filter })).map(parcelOf);
    if (!all.length) throw new CadastreRefused(`The cadastre has no parcel ${m[2].toUpperCase()} ${Number(m[3])} in ${hit.properties?.city ?? "this commune"}.`);
    // a merged commune may have the same number twice: the one nearer the address
    const mids = all.map((p) => ({ p, c: middle(outline(p.geometry, near)) })).sort((a, b) => Math.hypot(...a.c) - Math.hypot(...b.c));
    named = mids[0].p.ref;
    if (mids.length > 1) prefixes = mids.map((x) => x.p.ref.slice(5, 8));
    lon += mids[0].c[0] * near.perX; lat += mids[0].c[1] * near.perY;
  }
  const f = frameAt(lon, lat);
  const bbox = `${lat + radius * f.perY},${lon - radius * f.perX},${lat - radius * f.perY},${lon + radius * f.perX},urn:ogc:def:crs:EPSG::4326`;
  const [ps, bs] = await Promise.all([wfs(get, PARCEL, { BBOX: bbox }), wfs(get, BUILDING, { BBOX: bbox })]);
  const parcels = ps.map(parcelOf).filter((p) => p.ref).map((p) => ({ p, outlines: polygons(p.geometry).map((x) => open(x[0]).map((c) => toPlan(f, c))) }));
  const here = named || (q.at ? undefined : parcels.find((x) => x.outlines.some((o) => inside([0, 0], o)))?.p.ref);
  return {
    place: { label: String(hit.properties?.label ?? address), score: r2(Number(hit.properties?.score) || 0), lon, lat },
    radius, credit: CREDIT, cut: ps.length >= LIMIT.features || bs.length >= LIMIT.features, ...(prefixes.length ? { prefixes } : {}),
    parcels: parcels.map(({ p, outlines }) => ({
      ref: p.ref, name: `${p.section} ${p.number}`, commune: p.commune, m2: p.m2, outlines: outlines.map(round),
      ...(p.ref === here ? { here: true as const } : {}), ...(q.kept?.includes(p.ref) ? { kept: true as const } : {}),
    })),
    buildings: bs.map(footprintOf).map((b) => {
      const o = simplify(outline(b.geometry, f)), c = middle(o);
      const on = parcels.find((x) => x.outlines.some((r) => inside(c, r)))?.p.ref;
      return { id: b.id, m2: Math.round(shoelace(o)), outline: round(o), ...(on ? { parcel: on } : {}), ...(b.light ? { light: true as const } : {}) };
    }).sort((a, b) => b.m2 - a.m2),
  };
}

export interface Pick {
  parcels?: string[];
  /** An outline for a building of the home, or a new building with it. */
  buildings?: Array<{ id: string; building?: string; cls?: string; label?: string }>;
}

/** The chosen parcels and outlines, read from the cadastre again, as spatial ops on `tree`. */
export async function importOps(tree: Tree, pick: Pick, today: string, get: GetJson = getJson): Promise<Op[]> {
  const refs = [...new Set((Array.isArray(pick?.parcels) ? pick.parcels : []).map(String))];
  const wanted = Array.isArray(pick?.buildings) ? pick.buildings : [];
  if (!refs.length && !wanted.length) throw new CadastreRefused("Choose at least one parcel or building.");
  if (refs.length > LIMIT.parcels || wanted.length > LIMIT.buildings) throw new CadastreRefused(`At most ${LIMIT.parcels} parcels and ${LIMIT.buildings} buildings at a time.`);
  if (refs.some((r) => !/^[0-9A-Z]{14}$/.test(r)) || wanted.some((b) => !/^batiment\.\d+$/.test(String(b?.id)))) throw new CadastreRefused("Choose parcels and buildings from the search.");
  if (new Set(wanted.map((b) => b.id)).size !== wanted.length) throw new CadastreRefused("Each building outline goes to one building.");
  const homes = wanted.map((b) => b.building).filter(Boolean);
  if (new Set(homes).size !== homes.length) throw new CadastreRefused("A building takes one outline. Choose a different building for each.");
  if (!tree.site) throw new CadastreRefused("Describe the home first (its house and levels); then its parcels can be added.");
  const isBuilding = (n: SpaceNode, iri: string): boolean => (n.iri === iri && n.kind === "building") || n.children.some((c) => isBuilding(c, iri));
  if (homes.some((b) => !isBuilding(tree.site!, b!))) throw new CadastreRefused("An outline goes on a building of this home.");
  const [ps, bs] = await Promise.all([
    refs.length ? wfs(get, PARCEL, { CQL_FILTER: `idu IN (${refs.map((r) => `'${r}'`).join(",")})` }) : [],
    wanted.length ? wfs(get, BUILDING, { FEATUREID: wanted.map((b) => b.id).join(",") }) : [],
  ]);
  const parcels = refs.map((r) => ps.map(parcelOf).find((p) => p.ref === r));
  const prints = wanted.map((b) => bs.map(footprintOf).find((x) => x.id === b.id));
  if (parcels.includes(undefined) || prints.includes(undefined)) throw new CadastreRefused("The cadastre has changed since the search. Search again.");
  const ops: Op[] = [];
  let frame = tree.frame;
  if (!frame) {
    // the plan's [0, 0]: the north-west corner of what is taken first
    const all = [...parcels, ...prints].flatMap((x) => polygons(x!.geometry).flatMap((p) => p[0]));
    frame = frameAt(all.reduce((m, c) => Math.min(m, c[0]), Infinity), all.reduce((m, c) => Math.max(m, c[1]), -Infinity));
    ops.push({ op: "georeference", frame });
  }
  for (const p of parcels) ops.push({ op: "parcel", ref: p!.ref, label: `${p!.section} ${p!.number}`, m2: p!.m2, geometry: p!.geometry, source: SOURCE, on: today });
  wanted.forEach((b, i) => {
    const points = simplify(outline(prints[i]!.geometry, frame!));
    if (b.building) { ops.push({ op: "geometry", iri: b.building, points }); return; }
    ops.push({ op: "add", parent: tree.site!.iri, cls: b.cls || "dhc:Outbuilding", label: b.label?.trim() || `Building ${i + 1}`, ref: `cad${i}` }, { op: "geometry", iri: `$cad${i}`, points });
  });
  return ops;
}
