/**
 * A home's spaces in its configuration graph (darkfactory ADR 0025): the
 * site, its buildings and outdoor areas (an area holding its zones), the
 * buildings' levels, the rooms on them and the zones (rec:Zone) in a room: a
 * part set aside for a use, without walls of its own. A zone on a level
 * instead of in a room may span several of that level's rooms.
 *
 * Pure (n3 only), for the configurations function (the Portal's spaces page)
 * and the MCP's spatial tools, so a person and a chat follow the same rules,
 * generated from the T-Box (rules.generated.ts, scripts/spatial-rules.mjs).
 *
 *   readSpatial(ttl)            the tree, what is located in each space, the
 *                               rooms no level holds yet, and suggestions
 *   applySpatial(ttl, ops, o)   edits as a list of ops → the new Turtle, or
 *                               the problems and nothing changed
 *
 * Only spatial facts are touched: everything else in the graph (the
 * electrical design, its rec:locatedIn) is kept, triple for triple.
 * Containment is written both ways, rec:hasPart and rec:isPartOf. The rooms a
 * zone spans are brick:hasPart, one way: each room's place stays its level.
 *
 * Every space has a number, <floor>.<running number> ("0.3", "-1.2"), as its
 * dct:identifier (ADR 0025, amended): numberSpaces gives it and keeps it.
 *
 * The plot's parcels (ADR 0035) are the official cadastre's, in open terms:
 * INSPIRE's cp:CadastralParcel with its GeoSPARQL outline in WGS84, and the
 * site plan's place on the map as REC's rec:Geotransform. They are no spaces:
 * nothing goes in them, and nobody redraws them.
 */
import { DataFactory, Parser, Store, Writer, type Quad, type Term } from "n3";
import { RULES, type Field, type Kind } from "./rules.generated";

export { RULES };
export type { Kind };

const { namedNode, literal, quad } = DataFactory;
const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const RDFS = "http://www.w3.org/2000/01/rdf-schema#";
const XSD = "http://www.w3.org/2001/XMLSchema#";
const DHC = "https://digitalhome.cloud/ontology#";
const DHP = "https://digitalhome.cloud/pro#";
const REC = "https://w3id.org/rec#";
const BRICK = "https://brickschema.org/schema/Brick#";
const TYPE = RDF + "type", LABEL = RDFS + "label";
const HAS_PART = REC + "hasPart", IS_PART_OF = REC + "isPartOf";
/** A zone on a level → the rooms it spans. */
const SPANS = BRICK + "hasPart";
const LOCATED = [REC + "locatedIn", BRICK + "hasLocation"];
const PLAN = DHC + "planGeometry", SPOT = DHC + "planPosition", OPENING = DHC + "planOpening", AREA = DHC + "floorAreaM2", LEVEL_NO = DHC + "levelNumber";
const CP = "http://inspire.ec.europa.eu/ont/cp#", GEO = "http://www.opengis.net/ont/geosparql#", DCT = "http://purl.org/dc/terms/";
/** A space's number: "0.3" is the third space on the ground floor. */
const CODE = DCT + "identifier";
const PARCEL = CP + "CadastralParcel", CONTAINS = GEO + "sfContains";
const TRANSFORM = { lon: REC + "originX", lat: REC + "originY", perX: REC + "widthScaleFactor", perY: REC + "heightScaleFactor" } as const;
export const INSTANCE = "https://digitalhome.cloud/instance/";
/** The openings a room's walls may have on the plan: REC's door and window. */
export const OPENINGS: Record<string, "door" | "window"> = { [REC + "Door"]: "door", [REC + "Window"]: "window" };

export const PREFIXES = { rdf: RDF, rdfs: RDFS, xsd: XSD, dhc: DHC, dhp: DHP, rec: REC, brick: BRICK, cp: CP, geo: GEO, dct: DCT };
const short = (iri: string) => {
  for (const [p, ns] of Object.entries(PREFIXES)) if (iri.startsWith(ns)) return `${p}:${iri.slice(ns.length)}`;
  return iri;
};
const long = (s: string) => {
  const m = /^([a-z]+):(.+)$/.exec(s);
  return m && (PREFIXES as Record<string, string>)[m[1]] ? (PREFIXES as Record<string, string>)[m[1]] + m[2] : s;
};
const tail = (iri: string) => iri.slice(Math.max(iri.lastIndexOf("/"), iri.lastIndexOf("#")) + 1);

export type Value = string | number | boolean | Point[];
export type Point = [number, number];
export interface Located {
  iri: string; id: string; label: string; types: string[]; /** Where it is drawn on its level's plan, in metres. */ at?: Point;
  /** The cabinet it is mounted on (rec:mountedOn, ADR 0032): drawn with the cabinet, not on its own. */ on?: string;
}
/** A door or window in a room's wall: its centre on the plan (it sits on the nearest wall) and its width, in metres. */
export interface Opening { iri: string; id: string; cls: string; kind: "door" | "window"; label: string; at?: Point; width?: number }
export interface SpaceNode {
  iri: string; id: string; cls: string; kind: Kind;
  /** Its name, without its number when the name was written with it ("0.3 Salon"). */
  label: string;
  /** Its number, <floor>.<running number>; outside is floor 0. None for the site, a building, a level, or a space on no numbered level. */
  code?: string;
  fields: Record<string, Value>;
  /** The outline on its level's plan, in metres. */
  plan?: Point[];
  children: SpaceNode[];
  located: Located[];
  /** Its doors and windows (they are located in it, too, but not listed under located). */
  openings: Opening[];
  /** The rooms a zone on a level spans, by IRI. */
  spans?: string[];
  /** A pro edge room's level, as written there (dhp:level), until it is on a level node. */
  proLevel?: string;
}
/** Where the site plan lies: lon = frame.lon + x · perX, lat = frame.lat + y · perY (north up, y down). */
export interface Frame { lon: number; lat: number; perX: number; perY: number }
/** A parcel of the official cadastre, its outlines on the site plan in metres. */
export interface Parcel { iri: string; ref: string; label: string; m2?: number; outlines: Point[][]; source?: string; on?: string }
export interface Tree {
  site: SpaceNode | null;
  /** Spaces no parent holds (a pro edge's rooms, a building without a site). */
  loose: SpaceNode[];
  /** Edits worth offering, as ops: the pro edge's levels as level nodes. */
  suggestions: Array<{ say: string; ops: Op[] }>;
  /** The plot's parcels and where the site plan lies, once taken from a cadastre. */
  parcels?: Parcel[]; frame?: Frame;
}

export type Op =
  | { op: "add"; parent?: string; cls: string; label: string; fields?: Record<string, Value | null>; ref?: string }
  | { op: "set"; iri: string; fields: Record<string, Value | null> }
  | { op: "rename"; iri: string; label: string }
  /** Another number on its floor; the space that has it gets this one's. */
  | { op: "number"; iri: string; code: string }
  | { op: "retype"; iri: string; cls: string }
  | { op: "move"; iri: string; parent: string }
  | { op: "remove"; iri: string }
  | { op: "geometry"; iri: string; points: Point[] | null }
  /** The rooms a zone on a level spans, all of that level (the whole list; empty: none). */
  | { op: "span"; iri: string; rooms: string[] }
  /** A device or point drawn on the plan of the space it is located in (null: not drawn). */
  | { op: "place"; iri: string; at: Point | null }
  /** A door or window in a room's wall; at its centre, on the plan, width in metres. */
  | { op: "addOpening"; room: string; cls: string; at: Point; width?: number; label?: string; ref?: string }
  | { op: "moveOpening"; iri: string; at?: Point; width?: number }
  | { op: "removeOpening"; iri: string }
  | { op: "removeParcel"; iri: string }
  /** From a cadastre service only (applySpatial's `official`), never typed by a person or a chat. */
  | { op: "georeference"; frame: Frame }
  | { op: "parcel"; ref: string; label: string; m2: number; geometry: { type: string; coordinates: unknown }; source: string; on: string };

/* --------------------------------------------------------------- reading -- */

const parse = (ttl: string) => new Store(new Parser().parse(ttl ?? ""));
const one = (g: Store, s: string, p: string) => g.getObjects(s, p, null)[0];

/** The rules' class of a node, else a room by its name (a rec:…Room a graph may carry). */
function classOf(g: Store, iri: string): { cls: string; kind: Kind } | null {
  const types = g.getObjects(iri, TYPE, null).map((t) => t.value);
  for (const t of types) { const c = RULES.classes[t]; if (c) return { cls: t, kind: c.kind }; }
  const room = types.find((t) => (t.startsWith(REC) || t.startsWith(DHC)) && /(Room|Space)$/.test(t) && t !== REC + "OutdoorSpace");
  return room ? { cls: room, kind: "room" } : null;
}

const valueOf = (t: Term, f?: Field): Value => {
  const v = t.value;
  if (f?.type === "boolean") return v === "true" || v === "1";
  if (f?.type === "integer" || f?.type === "decimal") return Number(v);
  return v;
};
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** A door or window, if the node is one. */
function openingOf(g: Store, iri: string): Opening | null {
  const cls = g.getObjects(iri, TYPE, null).map((t) => t.value).find((t) => OPENINGS[t]);
  if (!cls) return null;
  let at: Point | undefined, width: number | undefined;
  const raw = one(g, iri, OPENING)?.value;
  if (raw) {
    try { const o = JSON.parse(raw); at = spotOf(JSON.stringify(o.at)); if (Number.isFinite(o.width)) width = o.width; } catch { /* left undrawn */ }
  }
  return { iri, id: tail(iri), cls: short(cls), kind: OPENINGS[cls], label: one(g, iri, LABEL)?.value ?? "", ...(at ? { at } : {}), ...(width ? { width } : {}) };
}

/** A JSON [x, y], or nothing. */
function spotOf(v: string | undefined): Point | undefined {
  if (!v) return undefined;
  try { const p = JSON.parse(v); return Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) ? [p[0], p[1]] : undefined; } catch { return undefined; }
}

/** A longitude and latitude on the site plan, in metres. */
export const toPlan = (f: Frame, [lon, lat]: Point): Point => [(lon - f.lon) / f.perX, (lat - f.lat) / f.perY];

function frameOf(g: Store, site: string): Frame | undefined {
  const t = one(g, site, REC + "georeference")?.value;
  if (!t) return undefined;
  const f = Object.fromEntries(Object.entries(TRANSFORM).map(([k, p]) => [k, Number(one(g, t, p)?.value ?? NaN)])) as unknown as Frame;
  return Object.values(f).every(Number.isFinite) && f.perX && f.perY ? f : undefined;
}

function parcelsOf(g: Store, f: Frame | undefined): Parcel[] {
  return g.getSubjects(TYPE, PARCEL, null).map((s) => {
    const iri = s.value, m2 = Number(one(g, iri, CP + "CadastralParcel.areaValue")?.value ?? NaN);
    const geom = one(g, iri, CP + "CadastralParcel.geometry")?.value, raw = geom && one(g, geom, GEO + "asGeoJSON")?.value;
    let outlines: Point[][] = [];
    if (f && raw) {
      try {
        const j = JSON.parse(raw), polys = (j.type === "Polygon" ? [j.coordinates] : j.coordinates) as Point[][][];
        outlines = polys.map((p) => p[0].slice(0, -1).map((c) => toPlan(f, c).map((v) => Math.round(v * 100) / 100 + 0) as Point));
      } catch { /* an outline that is not GeoJSON is left out */ }
    }
    const source = one(g, iri, DCT + "source")?.value, on = one(g, iri, DCT + "date")?.value;
    return {
      iri, ref: one(g, iri, CP + "CadastralParcel.nationalCadastralReference")?.value ?? tail(iri), label: one(g, iri, LABEL)?.value ?? tail(iri),
      ...(Number.isFinite(m2) ? { m2 } : {}), outlines, ...(source ? { source } : {}), ...(on ? { on } : {}),
    };
  }).sort((a, b) => a.ref.localeCompare(b.ref));
}

/* --------------------------------------------------------------- numbers -- */

const AS_CODE = /^(-?\d{1,3})\.(\d{1,3})$/;
/** A name written with its number: "0.3 Salon". */
const CODED_NAME = /^(-?\d{1,3}\.\d{1,3})\s+(\S.*)$/;
const floorOf = (code: string) => Number(code.slice(0, code.indexOf(".")));
const runningOf = (code: string) => Number(code.slice(code.indexOf(".") + 1));
const bare = (label: string, code: string | undefined) => { const m = CODED_NAME.exec(label); return m && m[1] === code ? m[2] : label; };

/**
 * Gives every space that has none its number, <floor>.<running number>, and
 * leaves the others theirs: a number is on a door label or in a photo's
 * caption. Written into the graph by each change of the spaces, and into the
 * reader's copy only when nothing was changed yet: the same numbers both times.
 *
 *   the floor     the level's number; outside is 0. A basement without one is
 *                 -1, a roof level the one above the highest, and keeps it
 *   the number    the one its name starts with ("0.3 Salon"), when it is free
 *                 and of its floor; else the next on the floor, over all
 *                 buildings, by name, each room's zones right after it
 */
function numberSpaces(g: Store): void {
  const kinds = new Map<string, Kind>();
  for (const s of new Set(g.getSubjects(TYPE, null, null).map((t) => t.value))) {
    const c = s.startsWith("http") ? classOf(g, s) : null;
    if (c) kinds.set(s, c.kind);
  }
  const name = (s: string) => one(g, s, LABEL)?.value ?? "";
  const up = (s: string) => [...g.getObjects(s, IS_PART_OF, null), ...g.getSubjects(HAS_PART, s, null)].map((t) => t.value).find((p) => p !== s && kinds.has(p));
  const numberOf = (l: string) => { const v = one(g, l, LEVEL_NO)?.value; return v !== undefined && Number.isInteger(Number(v)) ? Number(v) : undefined; };
  const levels = [...kinds].filter(([, k]) => k === "level").map(([s]) => s);
  for (const b of new Set(levels.map(up))) {
    const own = levels.filter((l) => up(l) === b), open = own.filter((l) => numberOf(l) === undefined);
    const is = (cls: string) => open.filter((l) => classOf(g, l)!.cls === REC + cls);
    const give = (l: string, n: number) => {
      if (own.some((x) => numberOf(x) === n)) return;
      g.removeQuads(g.getQuads(l, LEVEL_NO, null, null));
      g.addQuad(quad(namedNode(l), namedNode(LEVEL_NO), literal(String(n), namedNode(XSD + "integer"))));
    };
    const cellars = is("BasementLevel"), roofs = is("RoofLevel");
    if (cellars.length === 1) give(cellars[0], -1);
    // a roof only once every floor below it has its number
    if (roofs.length === 1 && own.length > 1 && own.every((l) => l === roofs[0] || numberOf(l) !== undefined)) give(roofs[0], Math.max(0, ...own.map((l) => numberOf(l) ?? 0)) + 1);
  }
  const floor = (s: string): number | undefined => {
    const seen = new Set<string>();
    for (let p: string | undefined = s; p && !seen.has(p); p = up(p)) {
      seen.add(p);
      if (kinds.get(p) === "level") return numberOf(p);
      if (kinds.get(p) === "outdoor") { const q = up(p); if (!q || kinds.get(q) === "site") return 0; }
    }
    return undefined;
  };
  const byName = (a: string, b: string) => name(a).localeCompare(name(b), "en") || a.localeCompare(b);
  const spaces = [...kinds].filter(([, k]) => k === "room" || k === "zone" || k === "outdoor").map(([s]) => s).sort(byName);
  const held = new Map<string, string[]>();
  for (const s of spaces) { const p = up(s); if (p && spaces.includes(p)) held.set(p, [...(held.get(p) ?? []), s]); }
  const inOrder: string[] = [];
  const walk = (s: string) => { if (!inOrder.includes(s)) { inOrder.push(s); (held.get(s) ?? []).forEach(walk); } };
  spaces.filter((s) => !spaces.includes(up(s) ?? "")).forEach(walk);

  const taken = new Set<string>(), now = new Map<string, string>(), before = new Map<string, string>();
  const codes = (s: string) => g.getObjects(s, CODE, null).map((t) => t.value).filter((v) => AS_CODE.test(v)).sort();
  const claim = (s: string, code: string | undefined) => {
    if (!code || now.has(s) || taken.has(code) || floorOf(code) !== floor(s)) return;
    now.set(s, code); taken.add(code);
  };
  for (const s of inOrder) { const c = codes(s); if (c.length) before.set(s, c[0]); c.forEach((x) => claim(s, x)); }
  for (const s of inOrder) if (!before.has(s)) claim(s, CODED_NAME.exec(name(s))?.[1]);
  const last = new Map<number, number>();
  for (const c of taken) last.set(floorOf(c), Math.max(last.get(floorOf(c)) ?? 0, runningOf(c)));
  // a floor that got another number keeps its order
  const open = inOrder.filter((s) => !now.has(s));
  const was = (s: string) => (before.has(s) ? runningOf(before.get(s)!) : Infinity);
  for (const s of [...open].sort((a, b) => (was(a) === was(b) ? open.indexOf(a) - open.indexOf(b) : was(a) - was(b)))) {
    const f = floor(s);
    if (f === undefined) continue;
    const n = (last.get(f) ?? 0) + 1;
    last.set(f, n);
    now.set(s, `${f}.${n}`);
  }
  for (const s of inOrder) {
    const code = now.get(s);
    // a name written with a number it no longer has loses it
    const old = before.get(s);
    if (old && old !== code && bare(name(s), old) !== name(s)) {
      const rest = bare(name(s), old);
      g.removeQuads(g.getQuads(s, LABEL, null, null));
      g.addQuad(quad(namedNode(s), namedNode(LABEL), literal(rest)));
    }
    if (codes(s).join() === (code ?? "") && g.countQuads(s, CODE, null, null) <= 1) continue;
    g.removeQuads(g.getQuads(s, CODE, null, null));
    if (code) g.addQuad(quad(namedNode(s), namedNode(CODE), literal(code)));
  }
}

export function readSpatial(ttl: string): Tree {
  const g = parse(ttl);
  numberSpaces(g);
  const nodes = new Map<string, SpaceNode>();
  for (const s of new Set(g.getSubjects(TYPE, null, null).map((t) => t.value))) {
    if (!s.startsWith("http")) continue;
    const c = classOf(g, s);
    if (!c) continue;
    const fields: Record<string, Value> = {};
    for (const f of RULES.classes[c.cls]?.fields ?? []) {
      const v = one(g, s, f.iri);
      if (v && !f.plan) fields[short(f.iri)] = valueOf(v, f);
    }
    let plan: Point[] | undefined;
    const pg = one(g, s, PLAN);
    if (pg) { try { const p = JSON.parse(pg.value).points; if (Array.isArray(p)) plan = p; } catch { /* a plan that is not JSON is left out */ } }
    const proLevel = one(g, s, DHP + "level")?.value;
    const spans = c.kind === "zone" ? g.getObjects(s, SPANS, null).map((t) => t.value).filter((r) => classOf(g, r)?.kind === "room").sort() : [];
    const code = ["room", "zone", "outdoor"].includes(c.kind) ? one(g, s, CODE)?.value : undefined;
    nodes.set(s, {
      iri: s, id: tail(s), cls: short(c.cls), kind: c.kind, label: bare(one(g, s, LABEL)?.value ?? "", code), ...(code ? { code } : {}), fields,
      ...(plan ? { plan } : {}), children: [], located: [], openings: [], ...(spans.length ? { spans } : {}), ...(proLevel ? { proLevel } : {}),
    });
  }
  const parentOf = (s: string) => g.getObjects(s, IS_PART_OF, null).map((t) => t.value).find((p) => nodes.has(p))
    ?? g.getSubjects(HAS_PART, s, null).map((t) => t.value).find((p) => nodes.has(p));
  const roots: SpaceNode[] = [];
  for (const n of nodes.values()) {
    const p = parentOf(n.iri);
    if (p && p !== n.iri) nodes.get(p)!.children.push(n); else roots.push(n);
    for (const pr of LOCATED) {
      for (const x of g.getSubjects(pr, n.iri, null)) {
        if (nodes.has(x.value) || n.located.some((l) => l.iri === x.value) || n.openings.some((l) => l.iri === x.value)) continue;
        const ok = openingOf(g, x.value);
        if (ok) { n.openings.push(ok); continue; }
        const spot = spotOf(one(g, x.value, SPOT)?.value);
        const on = one(g, x.value, REC + "mountedOn")?.value;
        n.located.push({
          iri: x.value, id: tail(x.value), label: one(g, x.value, LABEL)?.value ?? "", types: g.getObjects(x, TYPE, null).map((t) => short(t.value)),
          ...(spot ? { at: spot } : {}), ...(on ? { on } : {}),
        });
      }
    }
  }
  const order = (a: SpaceNode, b: SpaceNode) =>
    a.kind === "level" && b.kind === "level"
      ? Number(a.fields["dhc:levelNumber"] ?? 0) - Number(b.fields["dhc:levelNumber"] ?? 0) || a.label.localeCompare(b.label)
      : a.code && b.code ? floorOf(a.code) - floorOf(b.code) || runningOf(a.code) - runningOf(b.code)
        : a.label.localeCompare(b.label) || a.id.localeCompare(b.id);
  const sort = (list: SpaceNode[]) => { list.sort(order); for (const n of list) { sort(n.children); n.located.sort((a, b) => a.label.localeCompare(b.label)); n.openings.sort((a, b) => a.id.localeCompare(b.id)); } };
  sort(roots);
  const site = roots.find((n) => n.kind === "site") ?? null;
  const loose = roots.filter((n) => n !== site);

  // the pro edge writes a room's level as text: offer level nodes under the (first) building
  const suggestions: Tree["suggestions"] = [];
  const building = site?.children.find((c) => c.kind === "building");
  const pro = loose.filter((n) => n.kind === "room" && n.proLevel);
  if (building && pro.length) {
    const names = [...new Set(pro.map((r) => r.proLevel!))].sort();
    const ops: Op[] = [];
    names.forEach((name, i) => {
      const have = building.children.find((c) => c.kind === "level" && c.label.trim().toLowerCase() === name.trim().toLowerCase());
      const ref = `lvl${i}`;
      if (!have) ops.push({ op: "add", parent: building.iri, cls: "rec:Level", label: name, ref });
      for (const r of pro.filter((x) => x.proLevel === name)) ops.push({ op: "move", iri: r.iri, parent: have ? have.iri : `$${ref}` });
    });
    suggestions.push({ say: `Put ${plural(pro.length, "room", "rooms")} on ${plural(names.length, "level", "levels")} (${names.join(", ")}), as the pro edge named them`, ops });
  }
  const frame = site ? frameOf(g, site.iri) : undefined;
  const parcels = parcelsOf(g, frame);
  return { site, loose, suggestions, ...(parcels.length ? { parcels } : {}), ...(frame ? { frame } : {}) };
}

/* --------------------------------------------------------------- editing -- */

export class SpatialRefused extends Error {}

/** A fresh local id, as the pro edge mints its own: kind-8 characters. */
const mint = (kind: string) => {
  const a = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < 8; i++) s += a[Math.floor(Math.random() * a.length)];
  return `${kind}-${s}`;
};

/** The polygon's area in m² (shoelace), to one decimal. */
export function polygonArea(points: Point[]): number {
  let a = 0;
  for (let i = 0; i < points.length; i++) {
    const [x1, y1] = points[i], [x2, y2] = points[(i + 1) % points.length];
    a += x1 * y2 - x2 * y1;
  }
  return Math.round(Math.abs(a / 2) * 10) / 10;
}

const LIMIT = { ops: 200, label: 80, points: 64, coord: 1000 };

function literalFor(f: Field, v: Value): Quad["object"] {
  switch (f.type) {
    case "boolean":
      if (typeof v !== "boolean") throw new SpatialRefused(`${f.label.en} is yes or no.`);
      return literal(String(v), namedNode(XSD + "boolean"));
    case "integer":
      if (!Number.isInteger(Number(v))) throw new SpatialRefused(`${f.label.en} is a whole number.`);
      return literal(String(Number(v)), namedNode(XSD + "integer"));
    case "decimal": {
      const n = Number(v);
      if (!Number.isFinite(n) || Math.abs(n) > 1e6) throw new SpatialRefused(`${f.label.en} is a number.`);
      return literal(String(Math.round(n * 1000) / 1000), namedNode(XSD + "decimal"));
    }
    case "json": return literal(JSON.stringify(v), namedNode(RDF + "JSON"));
    default: {
      const s = String(v).trim();
      if (s.length > 200) throw new SpatialRefused(`${f.label.en} is at most 200 characters.`);
      return literal(s);
    }
  }
}

/**
 * Apply `ops` to the graph. All or nothing: the first op the rules refuse
 * stops it, and the problem says which. `$ref` in a parent names a space an
 * earlier `add` of the same list made (its `ref`). `official`: the ops come
 * from a cadastre service, so they may hold parcels.
 */
export function applySpatial(ttl: string, ops: Op[], o: { homeId: string; official?: boolean }): { ttl: string; refs: Record<string, string>; problems: string[] } {
  const g = parse(ttl);
  const refs: Record<string, string> = {};
  if (!Array.isArray(ops) || !ops.length) return { ttl, refs, problems: ["Nothing to change."] };
  if (ops.length > LIMIT.ops) return { ttl, refs, problems: [`At most ${LIMIT.ops} changes at a time.`] };
  if (!/^h-[a-z0-9]{4,40}$/.test(o.homeId)) return { ttl, refs, problems: ["A home id is needed to name new spaces."] };

  numberSpaces(g);   // those already there keep the numbers they were shown with
  const node = (raw: string, what = "space") => {
    const iri = raw?.startsWith("$") ? refs[raw.slice(1)] : long(String(raw ?? ""));
    if (!iri || !classOf(g, iri)) throw new SpatialRefused(`No such ${what}: ${raw}.`);
    return iri;
  };
  const kindOf = (iri: string) => classOf(g, iri)!.kind;
  const kindOfOr = (iri: string) => classOf(g, iri)?.kind;
  const nameOf = (iri: string) => one(g, iri, LABEL)?.value || tail(iri);
  const ruleClass = (raw: string) => {
    const iri = long(raw);
    const c = RULES.classes[iri];
    if (!c) throw new SpatialRefused(`${raw} is not offered here. Ask for the types first.`);
    return { iri, ...c };
  };
  const allowed = (parent: string | null, kind: Kind) => {
    const pk: Kind | "none" = parent ? kindOf(parent) : "none";
    const ok = pk === "none" ? kind === "site" : RULES.under[pk].includes(kind);
    if (!ok) {
      const may = pk === "none" ? "the home itself" : RULES.under[pk].join(" or ") || "nothing";
      throw new SpatialRefused(pk === "none" ? `A ${kind} goes inside something; only the home itself stands alone.`
        : `A ${kind} can't go in ${nameOf(parent!)} (a ${pk}); it takes ${may}.`);
    }
  };
  const label = (s: unknown) => {
    const t = String(s ?? "").trim();
    if (!t || t.length > LIMIT.label) throw new SpatialRefused(`A name is 1 to ${LIMIT.label} characters.`);
    return t;
  };
  const setFields = (iri: string, fields: Record<string, Value | null> | undefined) => {
    const cls = RULES.classes[classOf(g, iri)!.cls];
    for (const [k, v] of Object.entries(fields ?? {})) {
      const f = cls?.fields.find((x) => x.iri === long(k));
      if (!f || f.plan) throw new SpatialRefused(`${nameOf(iri)} has no field ${k}.`);
      g.removeQuads(g.getQuads(iri, f.iri, null, null));
      if (v !== null && v !== "" && v !== undefined) g.addQuad(quad(namedNode(iri), namedNode(f.iri), literalFor(f, v)));
    }
  };
  const setOpening = (iri: string, at: Point | undefined, width: number) => {
    if (!Array.isArray(at) || at.length !== 2 || !at.every((v) => Number.isFinite(v) && Math.abs(v) <= LIMIT.coord)) throw new SpatialRefused("A door or window has its place [x, y] in metres.");
    if (!Number.isFinite(width) || width < 0.3 || width > 6) throw new SpatialRefused("A door or window is 0.3 to 6 m wide.");
    g.removeQuads(g.getQuads(iri, OPENING, null, null));
    const r = (v: number) => Math.round(v * 100) / 100;
    g.addQuad(quad(namedNode(iri), namedNode(OPENING), literal(JSON.stringify({ at: [r(at[0]), r(at[1])], width: r(width) }), namedNode(RDF + "JSON"))));
  };
  const unlink = (iri: string) => {
    g.removeQuads(g.getQuads(iri, IS_PART_OF, null, null));
    g.removeQuads(g.getQuads(null, HAS_PART, iri, null));
  };
  const link = (iri: string, parent: string) => {
    g.addQuad(quad(namedNode(parent), namedNode(HAS_PART), namedNode(iri)));
    g.addQuad(quad(namedNode(iri), namedNode(IS_PART_OF), namedNode(parent)));
  };
  const parentIn = (iri: string): string | undefined => [
    ...g.getObjects(iri, IS_PART_OF, null).map((t) => t.value), ...g.getSubjects(HAS_PART, iri, null).map((t) => t.value),
  ].find((p) => classOf(g, p));
  /** A space that leaves its level no longer spans rooms there, nor is it spanned. */
  const unspan = (iri: string) => {
    if (kindOfOr(iri) === "zone") g.removeQuads(g.getQuads(iri, SPANS, null, null));
    for (const z of g.getSubjects(SPANS, iri, null)) if (kindOfOr(z.value) === "zone") g.removeQuads(g.getQuads(z, SPANS, iri, null));
  };
  const dropParcel = (iri: string) => {
    for (const x of g.getObjects(iri, CP + "CadastralParcel.geometry", null)) g.removeQuads(g.getQuads(x, null, null, null));
    g.removeQuads([...g.getQuads(iri, null, null, null), ...g.getQuads(null, CONTAINS, iri, null)]);
  };
  const children = (iri: string) => new Set([
    ...g.getObjects(iri, HAS_PART, null).map((t) => t.value), ...g.getSubjects(IS_PART_OF, iri, null).map((t) => t.value),
  ].filter((c) => classOf(g, c)));

  try {
    for (const [i, op] of ops.entries()) {
      const at = `Change ${i + 1}: `;
      try {
        switch (op?.op) {
          case "add": {
            const c = ruleClass(op.cls);
            const parent = op.parent ? node(op.parent, "parent") : null;
            allowed(parent, c.kind);
            if (c.kind === "site" && g.getSubjects(TYPE, null, null).some((s) => classOf(g, s.value)?.kind === "site")) {
              throw new SpatialRefused("This home already has its site.");
            }
            const iri = `${INSTANCE}${o.homeId}/${c.kind}/${mint(c.kind)}`;
            g.addQuad(quad(namedNode(iri), namedNode(TYPE), namedNode(c.iri)));
            g.addQuad(quad(namedNode(iri), namedNode(LABEL), literal(label(op.label))));
            if (parent) link(iri, parent);
            setFields(iri, op.fields);
            if (op.ref) refs[op.ref] = iri;
            break;
          }
          case "set": setFields(node(op.iri), op.fields); break;
          case "rename": {
            const iri = node(op.iri);
            g.removeQuads(g.getQuads(iri, LABEL, null, null));
            g.addQuad(quad(namedNode(iri), namedNode(LABEL), literal(label(op.label))));
            break;
          }
          case "number": {
            const iri = node(op.iri), code = String(op.code ?? "").trim(), had = one(g, iri, CODE)?.value;
            if (!had) throw new SpatialRefused(`${nameOf(iri)} has no number: only rooms, zones and outdoor areas do, on a floor that has one.`);
            if (!AS_CODE.test(code) || floorOf(code) !== floorOf(had) || `${floorOf(code)}.${runningOf(code)}` !== code) throw new SpatialRefused(`A number on this floor is ${floorOf(had)}. and a running number, e.g. ${floorOf(had)}.4.`);
            const put = (s: string, from: string, to: string) => {
              const rest = bare(nameOf(s), from);
              g.removeQuads([...g.getQuads(s, CODE, null, null), ...g.getQuads(s, LABEL, null, null)]);
              g.addQuad(quad(namedNode(s), namedNode(CODE), literal(to)));
              g.addQuad(quad(namedNode(s), namedNode(LABEL), literal(rest)));
            };
            const other = g.getSubjects(CODE, literal(code), null).map((t) => t.value).find((s) => s !== iri && classOf(g, s));
            if (other) put(other, code, had);
            if (code !== had) put(iri, had, code);
            break;
          }
          case "retype": {
            const iri = node(op.iri), was = classOf(g, iri)!, c = ruleClass(op.cls);
            // a zone that gets walls becomes a room of its level: the same space, with its name, outline and devices
            const walled = was.kind === "zone" && c.kind === "room";
            if (walled) {
              const host = parentIn(iri);
              const level = host && kindOf(host) === "room" ? parentIn(host) : host;
              if (!level || kindOf(level) !== "level") throw new SpatialRefused(`${nameOf(iri)} is on no level yet, so it can't become a room.`);
              unspan(iri);
              unlink(iri);
              link(iri, level);
            } else if (c.kind !== was.kind) throw new SpatialRefused(`${nameOf(iri)} is a ${was.kind}; it can become another ${was.kind}, not a ${c.kind}.`);
            g.removeQuads(g.getQuads(iri, TYPE, namedNode(was.cls), null));
            g.addQuad(quad(namedNode(iri), namedNode(TYPE), namedNode(c.iri)));
            // fields the new class does not have go
            for (const f of RULES.classes[was.cls]?.fields ?? []) if (!c.fields.some((x) => x.iri === f.iri)) g.removeQuads(g.getQuads(iri, f.iri, null, null));
            break;
          }
          case "move": {
            const iri = node(op.iri), parent = node(op.parent, "parent");
            if (iri === parent) throw new SpatialRefused(`${nameOf(iri)} can't hold itself.`);
            for (let p: string | undefined = parent; p; p = g.getObjects(p, IS_PART_OF, null)[0]?.value) {
              if (p === iri) throw new SpatialRefused(`${nameOf(iri)} can't go inside what it holds.`);
            }
            allowed(parent, kindOf(iri));
            if (parentIn(iri) !== parent) unspan(iri);
            unlink(iri);
            link(iri, parent);
            g.removeQuads(g.getQuads(iri, DHP + "level", null, null));   // the level is the node now
            break;
          }
          case "remove": {
            const iri = node(op.iri);
            const kids = [...children(iri)];
            if (kids.length) throw new SpatialRefused(`${nameOf(iri)} still holds ${kids.map(nameOf).join(", ")}. Move or remove those first.`);
            const inIt = [...new Set(LOCATED.flatMap((p) => g.getSubjects(p, iri, null).map((t) => t.value)))];
            const openings = inIt.filter((x) => openingOf(g, x));
            const there = inIt.filter((x) => !openings.includes(x));
            if (there.length) {
              throw new SpatialRefused(`${nameOf(iri)} is where ${[...new Set(there)].slice(0, 6).map(nameOf).join(", ")}${there.length > 6 ? " and more" : ""} are. Move them in the design first.`);
            }
            for (const x of openings) g.removeQuads(g.getQuads(x, null, null, null));   // its doors and windows go with it
            g.removeQuads(g.getQuads(iri, null, null, null));
            g.removeQuads(g.getQuads(null, HAS_PART, iri, null));
            unspan(iri);
            break;
          }
          case "span": {
            const iri = node(op.iri, "zone");
            if (kindOf(iri) !== "zone") throw new SpatialRefused(`${nameOf(iri)} is a ${kindOf(iri)}; only a zone spans rooms.`);
            const level = parentIn(iri);
            if (!level || kindOf(level) !== "level") throw new SpatialRefused(`${nameOf(iri)} is in ${level ? nameOf(level) : "no space"}. Move it to the level first; then it can span rooms.`);
            if (!Array.isArray(op.rooms)) throw new SpatialRefused("rooms is a list of rooms.");
            const rooms = [...new Set(op.rooms.map((r) => node(r, "room")))];
            for (const r of rooms) {
              if (kindOf(r) !== "room" || parentIn(r) !== level) throw new SpatialRefused(`${nameOf(r)} is no room on ${nameOf(level)}, the zone's level.`);
            }
            g.removeQuads(g.getQuads(iri, SPANS, null, null));
            for (const r of rooms) g.addQuad(quad(namedNode(iri), namedNode(SPANS), namedNode(r)));
            break;
          }
          case "geometry": {
            const iri = node(op.iri);
            g.removeQuads(g.getQuads(iri, PLAN, null, null));
            if (op.points === null) break;
            const pts = op.points;
            if (!Array.isArray(pts) || pts.length < 3 || pts.length > LIMIT.points
              || !pts.every((p) => Array.isArray(p) && p.length === 2 && p.every((v) => Number.isFinite(v) && Math.abs(v) <= LIMIT.coord))) {
              throw new SpatialRefused(`An outline is 3 to ${LIMIT.points} points [x, y] in metres.`);
            }
            const clean = pts.map(([x, y]) => [Math.round(x * 100) / 100, Math.round(y * 100) / 100] as Point);
            g.addQuad(quad(namedNode(iri), namedNode(PLAN), literal(JSON.stringify({ points: clean }), namedNode(RDF + "JSON"))));
            g.removeQuads(g.getQuads(iri, AREA, null, null));
            g.addQuad(quad(namedNode(iri), namedNode(AREA), literal(String(polygonArea(clean)), namedNode(XSD + "decimal"))));
            break;
          }
          case "place": {
            const iri = long(String(op.iri ?? ""));
            if (!LOCATED.some((p) => g.getObjects(iri, p, null).some((t) => classOf(g, t.value)))) {
              throw new SpatialRefused(`${op.iri} is in no space, so it has no place on a plan.`);
            }
            g.removeQuads(g.getQuads(iri, SPOT, null, null));
            if (op.at === null) break;
            const p = op.at;
            if (!Array.isArray(p) || p.length !== 2 || !p.every((v) => Number.isFinite(v) && Math.abs(v) <= LIMIT.coord)) {
              throw new SpatialRefused("A place is [x, y] in metres.");
            }
            g.addQuad(quad(namedNode(iri), namedNode(SPOT), literal(JSON.stringify([Math.round(p[0] * 100) / 100, Math.round(p[1] * 100) / 100]), namedNode(RDF + "JSON"))));
            break;
          }
          case "addOpening": {
            const room = node(op.room, "room");
            if (kindOf(room) !== "room") throw new SpatialRefused(`${nameOf(room)} is a ${kindOf(room)}; doors and windows go in a room's walls.`);
            const cls = long(String(op.cls ?? ""));
            const kind = OPENINGS[cls];
            if (!kind) throw new SpatialRefused(`${op.cls} is no opening: rec:Door or rec:Window.`);
            const iri = `${INSTANCE}${o.homeId}/opening/${mint(kind)}`;
            g.addQuad(quad(namedNode(iri), namedNode(TYPE), namedNode(cls)));
            g.addQuad(quad(namedNode(iri), namedNode(LABEL), literal(label(op.label || (kind === "door" ? "Door" : "Window")))));
            g.addQuad(quad(namedNode(iri), namedNode(REC + "locatedIn"), namedNode(room)));
            setOpening(iri, op.at, op.width ?? (kind === "door" ? 0.9 : 1.2));
            if (op.ref) refs[op.ref] = iri;
            break;
          }
          case "moveOpening": {
            const iri = long(String(op.iri ?? ""));
            const was = openingOf(g, iri);
            if (!was) throw new SpatialRefused(`${op.iri} is no door or window.`);
            setOpening(iri, op.at ?? was.at, op.width ?? was.width ?? 0.9);
            break;
          }
          case "removeOpening": {
            const iri = long(String(op.iri ?? ""));
            if (!openingOf(g, iri)) throw new SpatialRefused(`${op.iri} is no door or window.`);
            g.removeQuads(g.getQuads(iri, null, null, null));
            g.removeQuads(g.getQuads(null, null, iri, null));
            break;
          }
          case "removeParcel": {
            const iri = long(String(op.iri ?? ""));
            if (!g.getObjects(iri, TYPE, null).some((t) => t.value === PARCEL)) throw new SpatialRefused(`${op.iri} is no parcel.`);
            dropParcel(iri);
            break;
          }
          case "georeference":
          case "parcel": {
            if (!o.official) throw new SpatialRefused("Parcels come from the cadastre: search there and choose them.");
            const site = g.getSubjects(TYPE, null, null).map((t) => t.value).find((s) => kindOfOr(s) === "site");
            if (!site) throw new SpatialRefused("This home has no site yet.");
            const number = (v: number, type: string) => literal(String(v), namedNode(XSD + type));
            const put = (s: string, p: string, v: Quad["object"]) => g.addQuad(quad(namedNode(s), namedNode(p), v));
            if (op.op === "georeference") {
              const t = `${site}/georeference`;
              g.removeQuads([...g.getQuads(t, null, null, null), ...g.getQuads(site, REC + "georeference", null, null)]);
              put(site, REC + "georeference", namedNode(t));
              put(t, TYPE, namedNode(REC + "Geotransform"));
              for (const [k, p] of Object.entries(TRANSFORM)) put(t, p, number(op.frame[k as keyof Frame], "double"));
              for (const p of ["xRotationalScaleFactor", "yRotationalScaleFactor"]) put(t, REC + p, number(0, "double"));
              break;
            }
            const iri = `${INSTANCE}${o.homeId}/parcel/${op.ref}`, geom = `${iri}/geometry`;
            dropParcel(iri);                                   // taken again: the newer one counts
            put(site, CONTAINS, namedNode(iri));
            put(iri, TYPE, namedNode(PARCEL));
            put(iri, LABEL, literal(label(op.label)));
            put(iri, CP + "CadastralParcel.nationalCadastralReference", literal(op.ref));
            if (op.m2 > 0) put(iri, CP + "CadastralParcel.areaValue", number(op.m2, "decimal"));
            put(iri, CP + "CadastralParcel.geometry", namedNode(geom));
            put(geom, TYPE, namedNode(GEO + "Geometry"));
            put(geom, GEO + "asGeoJSON", literal(JSON.stringify({ type: op.geometry.type, coordinates: op.geometry.coordinates }), namedNode(GEO + "geoJSONLiteral")));
            put(iri, DCT + "source", namedNode(op.source));
            put(iri, DCT + "date", number(op.on as unknown as number, "date"));
            break;
          }
          default: throw new SpatialRefused(`${(op as { op?: string })?.op ?? "?"} is not a change: add, set, rename, number, retype, move, remove, geometry, span, place, addOpening, moveOpening, removeOpening or removeParcel.`);
        }
      } catch (e) {
        if (e instanceof SpatialRefused) throw new SpatialRefused(at + e.message);
        throw e;
      }
    }
  } catch (e) {
    if (e instanceof SpatialRefused) return { ttl, refs, problems: [e.message] };
    throw e;
  }
  numberSpaces(g);
  return { ttl: write(g), refs, problems: [] };
}

/** The graph as Turtle, with the usual prefixes. */
export function write(g: Store): string {
  const w = new Writer({ prefixes: PREFIXES });
  w.addQuads(g.getQuads(null, null, null, null));
  let out = "";
  w.end((err, result) => { if (err) throw err; out = result; });
  return out;
}

/** What may be added under a space (or at the top when none), for the pickers. */
export function choices(tree: Tree, under?: string): Array<{ cls: string; kind: Kind; label: { en: string; de: string; fr: string } }> {
  const find = (n: SpaceNode | null): SpaceNode | null => !n ? null : n.iri === long(under ?? "") || n.id === under ? n : n.children.map(find).find(Boolean) ?? null;
  const at = under ? find(tree.site) ?? tree.loose.map(find).find(Boolean) ?? null : null;
  if (under && !at) throw new SpatialRefused(`No such space: ${under}.`);
  const kinds: Kind[] = at ? RULES.under[at.kind] : tree.site ? RULES.under.site : ["site"];
  return Object.entries(RULES.classes).filter(([, c]) => kinds.includes(c.kind))
    .map(([iri, c]) => ({ cls: short(iri), kind: c.kind, label: c.label }))
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.label.en.localeCompare(b.label.en));
}
