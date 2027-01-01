/**
 * To-be scenarios (darkfactory ADR 0036), the pure part: a scenario is a
 * planning option that knows which as-is it was built on. Here: carrying it
 * over to a newer as-is, the outside part of an electrical scenario, and what
 * two scenarios are compared on. No AWS; the caller reads and saves.
 */
import { Parser, Store, Writer } from "n3";
import { FUNCTIONS } from "../capture-shared/functions.generated";
import { readBoards, type Op as BoardOp } from "../board-shared/board";
import type { Line, Need } from "../board-shared/catalogue";
import { readDevices } from "../device-shared/device";
import { readSpatial, type SpaceNode } from "../spatial-shared/spatial";

export type Lang = "en" | "de" | "fr";
const RDFS_LABEL = "http://www.w3.org/2000/01/rdf-schema#label";
const INSTANCE = "https://digitalhome.cloud/instance/";
const tail = (iri: string) => iri.slice(Math.max(iri.lastIndexOf("/"), iri.lastIndexOf("#")) + 1);
const parse = (ttl: string) => new Store(new Parser().parse(ttl ?? ""));
const PREFIXES = {
  rdfs: "http://www.w3.org/2000/01/rdf-schema#", dhc: "https://digitalhome.cloud/ontology#", dhp: "https://digitalhome.cloud/pro#",
  rec: "https://w3id.org/rec#", brick: "https://brickschema.org/schema/Brick#", s223: "http://data.ashrae.org/standard223#",
};

/* ------------------------------------------ onto a newer as-is ------------ */

/** What could not be carried over as it was. `gone`: the as-is no longer has it; `both`: changed in both, the scenario's kept. */
export interface Note { code: "gone" | "both"; label: string; what: string }

/**
 * The scenario on a newer as-is: what it changed against the as-is it was
 * built on (`was`), applied to the as-is of today (`now`). What the scenario
 * took out stays out; what it hangs on something the as-is no longer has is
 * left off, and named. A value both changed keeps the scenario's.
 */
export function carryOver(was: string, scenario: string, now: string): { ttl: string; notes: Note[] } {
  const W = parse(was), S = parse(scenario), N = parse(now);
  const all = (g: Store) => g.getQuads(null, null, null, null);
  const has = (g: Store, iri: string) => g.countQuads(iri, null, null, null) > 0;
  const name = (iri: string) => [S, W, N].map((g) => g.getObjects(iri, RDFS_LABEL, null)[0]?.value).find(Boolean) ?? tail(iri);
  const notes = new Map<string, Note>();
  const note = (code: Note["code"], label: string, what: string) => notes.set(`${code} ${label} ${what}`, { code, label, what });

  const added = all(S).filter((q) => !W.has(q)), removed = all(W).filter((q) => !S.has(q));
  const dropped = new Set(W.getSubjects(null, null, null).map((t) => t.value).filter((s) => !has(S, s)));
  const gone = (iri: string) => has(W, iri) && !has(N, iri);

  const out = new Store(all(N).filter((q) => !dropped.has(q.subject.value) && !(q.object.termType === "NamedNode" && dropped.has(q.object.value))));
  for (const q of removed) out.removeQuads(out.getQuads(q.subject, q.predicate, q.object, null));
  for (const q of added) {
    const s = q.subject.value;
    const link = q.object.termType === "NamedNode" && q.object.value.startsWith(INSTANCE);
    // a link is told from the scenario's own end, below
    if (gone(s)) { if (!link) note("gone", name(s), ""); continue; }
    if (link && gone(q.object.value)) { note("gone", name(q.object.value), name(s)); continue; }
    // one value in both, changed in both (a name, a size, a room): the scenario's
    const mine = S.getQuads(q.subject, q.predicate, null, null), theirs = N.getQuads(q.subject, q.predicate, null, null);
    const before = W.getQuads(q.subject, q.predicate, null, null);
    const single = mine.length === 1 && theirs.length === 1 && before.length <= 1 && (before.length === 1 || q.object.termType === "Literal");
    if (single && !theirs[0].object.equals(q.object) && !(before[0] && before[0].object.equals(theirs[0].object))) {
      out.removeQuads(out.getQuads(theirs[0].subject, theirs[0].predicate, theirs[0].object, null));
      if (theirs[0].object.termType === "NamedNode") {
        // and the newer as-is's way back to it (a room's isLocationOf)
        out.removeQuads(out.getQuads(theirs[0].object as never, null, q.subject as never, null).filter((b) => !S.has(b)));
      }
      note("both", name(s), tail(q.predicate.value));
    }
    out.addQuad(q);
  }
  const w = new Writer({ prefixes: PREFIXES });
  w.addQuads(out.getQuads(null, null, null, null));
  let ttl = "";
  w.end((err, r) => { if (err) throw err; ttl = r; });
  return { ttl, notes: [...notes.values()] };
}

/* ------------------------------------------------------- the outside ------ */

export type OutsideMode = "none" | "rcd" | "subboard";
export interface Choices {
  /** A board template's id (t4), and the space its board goes in. */
  template: string; room?: string;
  outside: OutsideMode;
  /** The outside areas that get a light and a socket, by id. */
  areas: string[]; pump: boolean; gate: boolean; surge: boolean;
}

/** Spaces outside: the outdoor areas, and the rooms that lie in the open. */
const OPEN_ROOMS = /(Balcony|Terrace|Patio|Porch|Loggia|Veranda|Carport)$/;
export function outsideAreas(ttl: string): Array<{ id: string; label: string; code?: string; within?: string }> {
  const t = readSpatial(ttl);
  const out: Array<{ id: string; label: string; code?: string; within?: string }> = [];
  const walk = (n: SpaceNode, up?: SpaceNode) => {
    if (n.kind === "outdoor" || OPEN_ROOMS.test(n.cls)) out.push({ id: n.id, label: n.label, ...(n.code ? { code: n.code } : {}), ...(up && up.kind !== "site" ? { within: up.label } : {}) });
    n.children.forEach((c) => walk(c, n));
  };
  for (const n of [t.site, ...t.loose]) if (n) walk(n);
  return out;
}

const WORDS: Record<string, Record<Lang, string>> = {
  rcd: { en: "RCD outside, 40 A 30 mA type A", de: "FI außen, 40 A 30 mA Typ A", fr: "ID extérieur, 40 A 30 mA type A" },
  board: { en: "Outside sub-board", de: "Unterverteiler außen", fr: "Tableau extérieur" },
  light: { en: "Outside lighting", de: "Außenbeleuchtung", fr: "Éclairage extérieur" },
  socket: { en: "Outside sockets", de: "Außensteckdosen", fr: "Prises extérieures" },
  pump: { en: "Garden pump", de: "Gartenpumpe", fr: "Pompe de jardin" },
  gate: { en: "Gate motor", de: "Torantrieb", fr: "Motorisation du portail" },
  surge: { en: "Surge protector", de: "Überspannungsschutz", fr: "Parafoudre" },
  oneLight: { en: "Light", de: "Leuchte", fr: "Luminaire" },
  oneSocket: { en: "Socket", de: "Steckdose", fr: "Prise" },
};

/**
 * The outside as ops on the board `main`: its own 30 mA RCD there, so a fault
 * in the garden leaves the house on, or a sub-board of its own; lighting and
 * sockets, and a pump or a gate on a circuit each. Every area picked gets one
 * light and one socket, to be moved or added to later.
 */
export function outsideOps(c: Choices, areas: Array<{ id: string; label: string }>, main: string, lang: Lang): BoardOp[] {
  if (c.outside === "none") return [];
  const w = (k: string) => WORDS[k][lang];
  const ops: BoardOp[] = [];
  const on = c.outside === "subboard" ? "$outside" : main;
  if (c.outside === "subboard") {
    ops.push({ op: "addSubBoard", parent: main, label: w("board"), rows: 1, modulesPerRow: 13, feed: { rating: 32, section: 10, phase: 1 }, ref: "outside" });
    if (c.surge) ops.push({ op: "addDevice", board: on, kind: "surge_protector", label: w("surge") });
  }
  ops.push({ op: "addRcd", board: on, label: w("rcd"), rating: 40, sensitivity: 30, type: "A", ref: "outsideRcd" });
  ops.push({ op: "addCircuit", rcd: "$outsideRcd", label: w("light"), type: "lighting", rating: 10, section: 1.5, ref: "outsideLight" });
  ops.push({ op: "addCircuit", rcd: "$outsideRcd", label: w("socket"), type: "socket", rating: 20, section: 2.5, ref: "outsideSocket" });
  if (c.pump) ops.push({ op: "addCircuit", rcd: "$outsideRcd", label: w("pump"), type: "dedicated", rating: 20, section: 2.5, points: 1, appliance: "pump", dedicated: true });
  if (c.gate) ops.push({ op: "addCircuit", rcd: "$outsideRcd", label: w("gate"), type: "dedicated", rating: 16, section: 2.5, points: 1, appliance: "gate", dedicated: true });
  for (const a of areas) {
    ops.push({ op: "addEndpoint", circuit: "$outsideLight", kind: "light", label: `${w("oneLight")} ${a.label}`.slice(0, 80), room: a.id, function: "actuators/passive/wall-light" });
    ops.push({ op: "addEndpoint", circuit: "$outsideSocket", kind: "socket", label: `${w("oneSocket")} ${a.label}`.slice(0, 80), room: a.id, function: "sockets/passive/outdoor" });
  }
  return ops;
}
export const surgeOp = (main: string, lang: Lang): BoardOp => ({ op: "addDevice", board: main, kind: "surge_protector", label: WORDS.surge[lang] });

/** Rows for a board so that a fifth stays free, as DHC's practice asks; never fewer than it has. */
export function rowsFor(used: number, rows: number, perRow: number): number {
  return Math.min(8, Math.max(rows, Math.ceil(used / 0.8 / perRow)));
}

/* --------------------------------------------------- what is compared ----- */

export type Group = "space" | "board" | "rcd" | "circuit" | "protection" | "point" | "device" | "opening";
type Fact = string | number | boolean | undefined;
export interface Thing { id: string; group: Group; label: string; facts: Record<string, Fact>; functions?: string[]; room?: { id: string; label: string } }

/** Everything of a configuration worth comparing, by id. */
export function things(ttl: string): Map<string, Thing> {
  const out = new Map<string, Thing>();
  const put = (t: Thing) => { if (!out.has(t.id)) out.set(t.id, t); };
  const b = readBoards(ttl);
  const named = new Map([...b.boards, ...b.rcds, ...b.circuits].map((x) => [x.id, x.label]));
  const of = (id?: string) => (id ? named.get(id) ?? id : undefined);
  const rcds = new Set(b.rcds.map((r) => r.id));
  for (const x of b.boards) {
    put({ id: x.id, group: "board", label: x.label, facts: { rows: x.rows, perRow: x.modulesPerRow, room: x.room?.label } });
    for (const i of x.items) {
      if (rcds.has(i.id)) put({ id: i.id, group: "rcd", label: i.label, facts: { rating: i.rating, sensitivity: i.sensitivity, rcdType: i.rcdType, board: x.label } });
      else if (!i.circuit) put({ id: i.id, group: "protection", label: i.label, facts: { kind: i.kind, rating: i.rating, board: x.label } });
    }
  }
  for (const c of b.circuits) put({ id: c.id, group: "circuit", label: c.label, facts: { type: c.type, rating: c.rating, section: c.section, phase: c.phase, rcd: of(c.rcd), board: of(c.board) } });
  for (const d of readDevices(ttl)) {
    put({ id: d.id, group: d.kind ? "point" : "device", label: d.label, functions: d.functions, facts: { room: d.room?.label, circuit: of(d.circuit), functions: [...d.functions].sort().join(", ") },
      ...(d.room ? { room: { id: tail(d.room.iri), label: d.room.label } } : {}) });
  }
  const walk = (n: SpaceNode, up?: string) => {
    put({ id: n.id, group: "space", label: n.label, facts: { type: n.cls, in: up, outline: n.plan ? JSON.stringify(n.plan) : undefined } });
    for (const o of n.openings) put({ id: o.id, group: "opening", label: o.label || o.kind, facts: { room: n.label, width: o.width, at: o.at ? JSON.stringify(o.at) : undefined } });
    n.children.forEach((c) => walk(c, n.label));
  };
  const t = readSpatial(ttl);
  for (const n of [t.site, ...t.loose]) if (n) walk(n);
  return out;
}

export interface Change { group: Group; label: string; change: "added" | "removed" | "changed"; fields?: Record<string, [Fact, Fact]> }
const fieldsOf = (a: Thing, b: Thing) => {
  const f: Record<string, [Fact, Fact]> = {};
  if (a.label !== b.label) f.label = [a.label, b.label];
  for (const k of new Set([...Object.keys(a.facts), ...Object.keys(b.facts)])) if (a.facts[k] !== b.facts[k]) f[k] = [a.facts[k], b.facts[k]];
  return f;
};
const ORDER: Group[] = ["space", "opening", "board", "protection", "rcd", "circuit", "point", "device"];
const sorted = (xs: Change[]) => xs.sort((a, b) => ORDER.indexOf(a.group) - ORDER.indexOf(b.group) || a.label.localeCompare(b.label));

/**
 * From `a` to `b`. Things are the same by id; two scenarios built apart share
 * none, so what is left over is matched by kind and name (`byName`).
 */
export function changes(a: Map<string, Thing>, b: Map<string, Thing>, byName = false): Change[] {
  const out: Change[] = [];
  const compare = (x: Thing, y: Thing) => {
    const fields = fieldsOf(x, y);
    if (Object.keys(fields).length) out.push({ group: y.group, label: y.label, change: "changed", fields });
  };
  const onlyA: Thing[] = [];
  const onlyB = new Map([...b].filter(([id]) => !a.has(id)));
  for (const [id, x] of a) { const y = b.get(id); if (y) compare(x, y); else onlyA.push(x); }
  for (const x of onlyA) {
    const twin = byName ? [...onlyB.values()].find((y) => y.group === x.group && y.label === x.label) : undefined;
    if (twin) { onlyB.delete(twin.id); compare(x, twin); }
    else out.push({ group: x.group, label: x.label, change: "removed" });
  }
  for (const y of onlyB.values()) out.push({ group: y.group, label: y.label, change: "added" });
  return sorted(out);
}

/* ---- cost ---- */

export interface Labour { label: string; amount: number }
export interface CostLine { key: string; count: number; what: { cls: string; rating?: number; sensitivity?: number; rcdType?: string; poles?: string; rows?: number; perRow?: number } | { function: string }; article?: string; price?: number }
export interface Cost { lines: CostLine[]; material: number; labour: number; total: number; /** Lines with no price: the total leaves them out. */ missing: number }

const needKey = (n: Need) => [n.cls, n.rating && `${n.rating}A`, n.sensitivity && `${n.sensitivity}mA`, n.rcdType?.[0], n.poles?.[0], n.rows && `${n.rows}x${n.modulesPerRow}`].filter(Boolean).join(" ");
const cents = (n: number) => Math.round(n * 100) / 100;

/** What is new against the as-is, priced with the home's own prices (the catalogues hold none). */
export function cost(bom: Line[], asIs: Map<string, Thing>, mine: Map<string, Thing>, asIsItems: Set<string>, prices: Record<string, number>, labour: Labour[]): Cost {
  const lines = new Map<string, CostLine>();
  const add = (key: string, what: CostLine["what"], article?: string) => {
    const l = lines.get(key) ?? { key, count: 0, what, ...(article ? { article } : {}), ...(prices[key] !== undefined ? { price: prices[key] } : {}) };
    l.count++;
    lines.set(key, l);
  };
  for (const l of bom) {
    if (!l.need || asIsItems.has(l.item)) continue;
    const n = l.need;
    add(needKey(n), { cls: n.cls, rating: n.rating, sensitivity: n.sensitivity, rcdType: n.rcdType?.[0], poles: n.poles?.[0], rows: n.rows, perRow: n.modulesPerRow },
      l.article && `${l.article.seller} ${l.article.reference}: ${l.article.label}`);
  }
  for (const [id, t] of mine) {
    if (asIs.has(id) || (t.group !== "point" && t.group !== "device")) continue;
    for (const f of t.functions?.length ? t.functions.slice(0, 1) : []) add(f, { function: f });
  }
  const list = [...lines.values()];
  const material = cents(list.reduce((s, l) => s + (l.price ?? 0) * l.count, 0));
  const work = cents(labour.reduce((s, l) => s + l.amount, 0));
  return { lines: list, material, labour: work, total: cents(material + work), missing: list.filter((l) => l.price === undefined).length };
}

/* ---- wishes ---- */

export interface Wish { id: string; want: "add" | "change" | "move" | "remove"; room: { iri?: string; label: string }; functions: string[]; device?: { iri?: string; label: string }; notes?: string }
export interface WishAnswer { id: string; text: string; /** null: nobody can tell from the plan; the person says. */ met: boolean | null; said?: boolean }

/** Does the scenario fulfil each wish? What the person said counts; else what the plan shows. */
export function wishes(list: Wish[], asIs: Map<string, Thing>, mine: Map<string, Thing>, said: Record<string, boolean>, lang: Lang): WishAnswer[] {
  const label = (code: string) => FUNCTIONS.find((f) => f.code === code)?.label[lang] ?? code.replace(/^.*other:/, "");
  return list.map((w) => {
    const text = [w.room.label, w.device?.label || w.functions.map(label).join(", "), w.notes].filter(Boolean).join(" · ");
    if (said[w.id] !== undefined) return { id: w.id, text, met: said[w.id], said: true };
    const id = w.device?.iri ? tail(w.device.iri) : undefined;
    const before = id ? asIs.get(id) : undefined, after = id ? mine.get(id) : undefined;
    let met: boolean | null = null;
    if (w.want === "add" && w.functions.length) {
      const room = w.room.iri ? tail(w.room.iri) : undefined;
      met = w.functions.every((f) => [...mine.values()].some((t) => !asIs.has(t.id) && t.functions?.includes(f) && (room ? t.room?.id === room : t.room?.label === w.room.label)));
    } else if (before && w.want === "remove") met = !after;
    else if (before && after && w.want === "move") met = before.room?.id !== after.room?.id;
    else if (before && after && w.want === "change" && Object.keys(fieldsOf(before, after)).length) met = true;
    return { id: w.id, text, met };
  });
}

