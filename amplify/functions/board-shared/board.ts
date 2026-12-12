/**
 * A home's distribution boards in its configuration graph (darkfactory ADR
 * 0027): the main board, its sub-boards (each fed by a circuit of a board
 * above), the German meter cabinet, and on each board its RCDs, devices and
 * the circuits' own breakers in rows and slots.
 *
 * Pure (n3 only), for the configurations function (the Portal's boards page)
 * and the MCP's board tools, so a person and a chat follow the same rules —
 * the pro edge's (digitalhome_pro_edge/designs.py): the same dhp: terms, so a
 * board made here is a board there, and back.
 *
 *   readBoards(ttl)                  the boards, their items and circuits
 *   applyBoards(ttl, ops, o)         edits as a list of ops → the new Turtle,
 *                                    or the problems and nothing changed
 *   templateOps(templateTtl, iri)    a board template (ADR 0017) as ops
 *   boardFindings(ttl, lang)         what is wrong (errors) or worth a look
 *                                    (warnings), besides the norm's shapes
 *
 * Only board facts are touched: the spaces and everything else are kept,
 * triple for triple.
 */
import { RULES } from "../spatial-shared/rules.generated";
import { PRACTICE } from "./practice.generated";
import { FUNCTIONS, FUNCTIONS_IRI } from "../capture-shared/functions.generated";
import { DataFactory, Parser, Store, Writer, type Quad } from "n3";

const { namedNode, literal, quad } = DataFactory;
const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const RDFS = "http://www.w3.org/2000/01/rdf-schema#";
const XSD = "http://www.w3.org/2001/XMLSchema#";
const DHC = "https://digitalhome.cloud/ontology#";
const DHP = "https://digitalhome.cloud/pro#";
const DHT = "https://digitalhome.cloud/templates#";
const REC = "https://w3id.org/rec#";
const BRICK = "https://brickschema.org/schema/Brick#";
const TYPE = RDF + "type", LABEL = RDFS + "label";
export const INSTANCE = "https://digitalhome.cloud/instance/";
export const PREFIXES = { rdf: RDF, rdfs: RDFS, xsd: XSD, dhc: DHC, dhp: DHP, rec: REC, brick: BRICK };

const P = {
  rows: DHP + "rows", perRow: DHP + "modulesPerRow", onBoard: DHP + "onBoard", modules: DHP + "modules", poles: DHP + "poles",
  row: DHP + "row", slot: DHP + "slot", kind: DHP + "protectionKind", appliance: DHP + "appliance", fedBy: DHP + "fedBy",
  partner: DHP + "partner", reference: DHP + "reference", toVerify: DHP + "toVerify",
  rating: DHC + "ratedCurrent", sensitivity: DHC + "sensitivityMA", rcdType: DHC + "rcdType", section: DHC + "crossSection",
  type: DHC + "hasCircuitType", phase: DHC + "phase", dedicated: DHC + "dedicated", points: DHC + "maxPoints",
  curve: DHC + "tripCurve", onCircuit: DHP + "onCircuit", pointKind: DHP + "kind", fn: DHP + "function",
  protection: DHC + "hasProtection", governedBy: DHC + "governedBy", located: REC + "locatedIn", locationOf: REC + "isLocationOf", hasPart: BRICK + "hasPart",
};
const C = {
  board: DHC + "DistributionBoard", cabinet: DHC + "MeterCabinet", rcd: DHC + "RCD", rcbo: DHC + "RCBO", circuit: DHC + "Circuit",
  protection: DHC + "ProtectionDevice", contactor: DHC + "Contactor", spd: DHC + "SurgeProtector",
  unidentified: DHP + "UnidentifiedDevice", bell: DHP + "BellTransformer", point: DHP + "Point",
};
/** The pro edge's point kinds: what sits at the end of a circuit. */
export const ENDPOINT_KINDS = ["socket", "light", "switch", "appliance", "outlet"];
const CURVES = ["B", "C", "D"];
const FEED = DHC + "CircuitType_SubBoardFeed";

/** What a person or a chat says → the T-Box's circuit type (as the pro edge's CIRCUIT_TYPES, and the feed). */
export const CIRCUIT_TYPES: Record<string, string> = {
  lighting: "CircuitType_Lighting", socket: "CircuitType_Socket", cooking: "CircuitType_Cooking",
  water_heater: "CircuitType_WaterHeater", heating: "CircuitType_Heating", floor_heating: "CircuitType_FloorHeating",
  ev_charger: "CircuitType_IRVE", dedicated: "CircuitType_DedicatedAppliance", sub_board_feed: "CircuitType_SubBoardFeed",
};
const TYPE_KEY = Object.fromEntries(Object.entries(CIRCUIT_TYPES).map(([k, v]) => [DHC + v, k]));
/** Board devices that are not a circuit's own breaker, with their class and usual width (the pro edge's DEVICES). */
export const DEVICES: Record<string, { cls: string; modules: number }> = {
  breaker: { cls: C.protection, modules: 1 }, fuse: { cls: C.protection, modules: 1 },
  contactor: { cls: C.contactor, modules: 1 }, surge_protector: { cls: C.spd, modules: 2 },
  main_breaker: { cls: C.protection, modules: 0 }, unidentified: { cls: C.unidentified, modules: 2 },
  bell_transformer: { cls: C.bell, modules: 2 },
};
const PROTECTION_KINDS = new Set(["breaker", "fuse", "main_breaker"]);
/** The meter cabinet's fields (VDE-AR-N 4100). */
export const FIELDS: Record<string, string> = {
  upper_connection: DHC + "UpperConnectionArea", meter: DHC + "MeterField", apz: DHC + "ApzField", distribution: DHC + "DistributionField",
};
/** The norm a home's circuits are governed by, and the edition its boards are checked against, by country. */
export const NORMS: Record<string, { norm: string; edition: string }> = {
  FR: { norm: DHC + "Norm_NFC15100", edition: "nfc15100-2024" },
  BE: { norm: DHC + "Norm_RGIE", edition: "rgie-2020" },
  DE: { norm: DHC + "Norm_DIN18015", edition: "din18015-2020" },
};
export const RCD_CIRCUITS = 8;        // circuits per 30 mA RCD, NF C 15-100
const LIMIT = { ops: 300, label: 80, rows: 8, perRow: 40, rating: 125, boards: 12 };

/* --------------------------------------------------------------- reading -- */

export interface Article { seller: string; reference: string }
export interface Item {
  iri: string; id: string; kind: string; label: string; modules: number; poles?: number;
  row?: number; slot?: number; rating?: number; sensitivity?: number; rcdType?: string; curve?: string;
  /** For a circuit's own breaker: the circuit's id. */
  circuit?: string; article?: Article; toVerify?: boolean;
}
export interface Circuit {
  iri: string; id: string; label: string; type?: string; rating?: number; section?: number; phase: number;
  dedicated: boolean; points?: number; appliance?: string; rcd?: string; board?: string; breaker?: string;
  /** A sub-board feed: the board it feeds. */
  feeds?: string; toVerify?: boolean;
  /** What hangs on it (dhp:onCircuit): devices and the pro edge's points. */
  endpoints: Endpoint[];
}
export interface Endpoint { iri: string; id: string; label: string; kind?: string; functions: string[]; room?: { iri: string; label: string } }
export interface Board {
  iri: string; id: string; kind: "board" | "cabinet"; label: string; rows: number; modulesPerRow: number;
  capacity: number; used: number; room?: { iri: string; label: string };
  /** A sub-board: the circuit that feeds it and the board that circuit is on. */
  fedBy?: { circuit: string; from?: string }; article?: Article;
  fields: Array<{ iri: string; id: string; kind: string; label: string; rows?: number }>;
  items: Item[];
}
export interface Boards { boards: Board[]; circuits: Circuit[]; rcds: Array<Item & { circuits: string[] }> }

const parse = (ttl: string) => new Store(new Parser().parse(ttl ?? ""));
const one = (g: Store, s: string, p: string) => g.getObjects(s, p, null)[0];
const num = (g: Store, s: string, p: string) => { const v = one(g, s, p)?.value; return v === undefined || v === "" ? undefined : Number(v); };
const str = (g: Store, s: string, p: string) => one(g, s, p)?.value;
const is = (g: Store, s: string, cls: string) => g.countQuads(s, TYPE, cls, null) > 0;
const tail = (iri: string) => iri.slice(Math.max(iri.lastIndexOf("/"), iri.lastIndexOf("#")) + 1);
const nameOf = (g: Store, iri: string) => str(g, iri, LABEL) || tail(iri);
const subjectsOf = (g: Store, cls: string) => g.getSubjects(TYPE, cls, null).map((t) => t.value);
const isBoard = (g: Store, iri: string) => is(g, iri, C.board) || is(g, iri, C.cabinet);
const isRcd = (g: Store, iri: string) => is(g, iri, C.rcd) || is(g, iri, C.rcbo);
const articleOf = (g: Store, iri: string): Article | undefined => {
  const seller = str(g, iri, P.partner), reference = str(g, iri, P.reference);
  return seller && reference ? { seller, reference } : undefined;
};
const byPlace = (a: Item, b: Item) => (a.row ?? 99) - (b.row ?? 99) || (a.slot ?? 99) - (b.slot ?? 99) || a.label.localeCompare(b.label);

function rcdOf(g: Store, circuit: string): string | undefined {
  return g.getObjects(circuit, P.protection, null).map((t) => t.value).find((p) => isRcd(g, p));
}
function breakersOf(g: Store, circuit: string): string[] {
  return g.getObjects(circuit, P.protection, null).map((t) => t.value).filter((p) => is(g, p, C.protection));
}

const FN_CODE = new Map(FUNCTIONS.map((f) => [FUNCTIONS_IRI + f.code.replace(/\//g, "-"), f.code]));
/** What hangs on a circuit, by room then name. */
function endpointsOf(g: Store, circuit: string): Endpoint[] {
  return g.getSubjects(P.onCircuit, circuit, null).map((t) => t.value).map((iri) => {
    const e: Endpoint = {
      iri, id: tail(iri), label: nameOf(g, iri),
      functions: g.getObjects(iri, P.fn, null).map((f) => (f.termType === "Literal" ? `other:${f.value}` : FN_CODE.get(f.value) ?? tail(f.value))),
    };
    const k = str(g, iri, P.pointKind); if (k) e.kind = k;
    const r = str(g, iri, P.located); if (r) e.room = { iri: r, label: nameOf(g, r) };
    return e;
  }).sort((a, b) => (a.room?.label ?? "~").localeCompare(b.room?.label ?? "~") || a.label.localeCompare(b.label));
}

function itemOf(g: Store, iri: string, circuitOf: Map<string, string>): Item {
  const kind = isRcd(g, iri) ? "rcd" : is(g, iri, C.protection) ? (str(g, iri, P.kind) ?? "breaker")
    : is(g, iri, C.contactor) ? "contactor" : is(g, iri, C.spd) ? "surge_protector"
      : is(g, iri, C.bell) ? "bell_transformer" : "unidentified";
  const it: Item = { iri, id: tail(iri), kind, label: nameOf(g, iri), modules: num(g, iri, P.modules) ?? 1 };
  const set = <K extends keyof Item>(k: K, v: Item[K] | undefined) => { if (v !== undefined) it[k] = v; };
  set("poles", num(g, iri, P.poles)); set("row", num(g, iri, P.row)); set("slot", num(g, iri, P.slot));
  set("rating", num(g, iri, P.rating)); set("sensitivity", num(g, iri, P.sensitivity)); set("rcdType", str(g, iri, P.rcdType)); set("curve", str(g, iri, P.curve));
  set("circuit", circuitOf.get(iri)); set("article", articleOf(g, iri));
  if (str(g, iri, P.toVerify) === "true") it.toVerify = true;
  return it;
}

/** The boards of a configuration graph, each with what sits on it, and every circuit. */
export function readBoards(ttl: string): Boards {
  const g = parse(ttl);
  const circuitOf = new Map<string, string>();
  const circuits: Circuit[] = subjectsOf(g, C.circuit).map((iri) => {
    const brk = breakersOf(g, iri);
    brk.forEach((b) => circuitOf.set(b, tail(iri)));
    const rcd = rcdOf(g, iri);
    const board = (brk[0] && str(g, brk[0], P.onBoard)) || (rcd && str(g, rcd, P.onBoard));
    const c: Circuit = { iri, id: tail(iri), label: nameOf(g, iri), phase: num(g, iri, P.phase) ?? 1, dedicated: str(g, iri, P.dedicated) === "true", endpoints: endpointsOf(g, iri) };
    const t = str(g, iri, P.type);
    if (t) c.type = TYPE_KEY[t] ?? tail(t);
    for (const [k, p] of [["rating", P.rating], ["section", P.section], ["points", P.points]] as const) { const v = num(g, iri, p); if (v !== undefined) c[k] = v; }
    const app = str(g, iri, P.appliance); if (app) c.appliance = app;
    if (rcd) c.rcd = tail(rcd);
    if (board) c.board = tail(board);
    if (brk[0]) c.breaker = tail(brk[0]);
    const feeds = g.getSubjects(P.fedBy, iri, null)[0]?.value; if (feeds) c.feeds = tail(feeds);
    if (str(g, iri, P.toVerify) === "true") c.toVerify = true;
    return c;
  }).sort((a, b) => a.label.localeCompare(b.label));

  const boardIris = [...new Set([...subjectsOf(g, C.board), ...subjectsOf(g, C.cabinet)])];
  const boards: Board[] = boardIris.map((iri) => {
    const rows = num(g, iri, P.rows) ?? 1, per = num(g, iri, P.perRow) ?? 13;
    const items = g.getSubjects(P.onBoard, iri, null).map((t) => itemOf(g, t.value, circuitOf)).sort(byPlace);
    const b: Board = {
      iri, id: tail(iri), kind: is(g, iri, C.cabinet) ? "cabinet" : "board", label: nameOf(g, iri), rows, modulesPerRow: per,
      capacity: rows * per, used: items.reduce((s, i) => s + i.modules, 0), items,
      fields: g.getObjects(iri, P.hasPart, null).map((f) => f.value)
        .map((f) => {
          const cls = g.getObjects(f, TYPE, null).map((t) => t.value).find((t) => Object.values(FIELDS).includes(t));
          const out: Board["fields"][number] = { iri: f, id: tail(f), kind: Object.entries(FIELDS).find(([, v]) => v === cls)?.[0] ?? "field", label: nameOf(g, f) };
          const r = num(g, f, P.rows); if (r !== undefined) out.rows = r;
          return out;
        }),
    };
    const room = str(g, iri, P.located); if (room) b.room = { iri: room, label: nameOf(g, room) };
    const feed = str(g, iri, P.fedBy);
    if (feed) { const from = circuits.find((c) => c.iri === feed)?.board; b.fedBy = from ? { circuit: tail(feed), from } : { circuit: tail(feed) }; }
    const a = articleOf(g, iri); if (a) b.article = a;
    return b;
  });
  // the main board(s) first, then each sub-board after the board that feeds it
  const order = (b: Board, seen = new Set<string>()): number => {
    if (!b.fedBy?.from || seen.has(b.id)) return 0;
    seen.add(b.id);
    const up = boards.find((x) => x.id === b.fedBy!.from);
    return up ? 1 + order(up, seen) : 0;
  };
  boards.sort((a, b) => (a.kind === "cabinet" ? -1 : 0) - (b.kind === "cabinet" ? -1 : 0) || order(a) - order(b) || a.label.localeCompare(b.label));
  const rcds = subjectsOf(g, C.rcd).concat(subjectsOf(g, C.rcbo).filter((r) => !is(g, r, C.rcd)))
    .map((r) => ({ ...itemOf(g, r, circuitOf), circuits: g.getSubjects(P.protection, r, null).map((c) => tail(c.value)) }))
    .sort(byPlace);
  return { boards, circuits, rcds };
}

/* --------------------------------------------------------------- editing -- */

export class BoardRefused extends Error {}

/** A fresh local id, as the pro edge mints its own: kind-8 characters. */
const mint = (kind: string) => {
  const a = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < 8; i++) s += a[Math.floor(Math.random() * a.length)];
  return `${kind}-${s}`;
};

type Num = number | string;
export type Op =
  | { op: "addBoard"; label: string; rows?: Num; modulesPerRow?: Num; room?: string; ref?: string }
  /** A sub-board below `parent`, fed by a new circuit there (its breaker on `parent`). */
  | { op: "addSubBoard"; parent: string; label: string; rows?: Num; modulesPerRow?: Num; room?: string;
      feed?: { rating?: Num; section?: Num; phase?: Num }; ref?: string }
  /** The German meter cabinet (VDE-AR-N 4100) with its fields. */
  | { op: "addMeterCabinet"; label?: string; rows?: Num; modulesPerRow?: Num; fields?: string[]; room?: string; ref?: string }
  | { op: "setBoard"; board: string; label?: string; rows?: Num; modulesPerRow?: Num; room?: string | null }
  | { op: "addRcd"; board: string; label?: string; rating: Num; sensitivity?: Num; type: string; poles?: Num; ref?: string }
  | { op: "addDevice"; board: string; kind: string; label: string; rating?: Num; sensitivity?: Num; modules?: Num; ref?: string }
  /** A circuit and its own breaker, below an RCD (on the RCD's board); a feed names the board instead. */
  | { op: "addCircuit"; rcd?: string; board?: string; label: string; type: string; rating: Num; section: Num;
      phase?: Num; points?: Num; appliance?: string; dedicated?: boolean; curve?: string; ref?: string }
  | { op: "setCircuit"; circuit: string; label?: string; type?: string; rating?: Num; section?: Num; phase?: Num;
      points?: Num | null; appliance?: string | null; dedicated?: boolean; curve?: string }
  /**
   * Something at the end of a circuit: an existing device (device-shared), or
   * a new point of the pro edge's kinds in a room, with the function picked.
   * As found, not as it should be: a device on a circuit of another type is a
   * warning, never refused (a baseline records what is there).
   */
  | { op: "addEndpoint"; circuit: string; device?: string; kind?: string; label?: string; room?: string; function?: string; ref?: string }
  | { op: "moveEndpoint"; item: string; circuit: string }
  /** Off its circuit; a bare point (no function, nothing else) goes with it. */
  | { op: "removeEndpoint"; item: string }
  | { op: "setRcd"; rcd: string; label?: string; rating?: Num; sensitivity?: Num; type?: string }
  | { op: "moveCircuit"; circuit: string; rcd: string }
  /** Where an item sits: row (1 = top) and the slot it starts at (1 = left); null clears it. */
  | { op: "place"; item: string; row: Num | null; slot?: Num | null }
  | { op: "remove"; item: string }
  /** A marketplace article for an item (checked by the caller against the home's country), or none. */
  | { op: "assignArticle"; item: string; seller: string | null; reference?: string | null };

const MODULES_OF_POLES = (poles: number) => poles;

export interface ApplyOptions { homeId: string; country?: string; /** What earlier runs of the same change made, for $ref. */ refs?: Record<string, string> }

/**
 * Apply `ops` to the graph. All or nothing: the first op refused stops it,
 * and the problem says which. `$ref` names what an earlier op of the same list
 * made (its `ref`).
 */
export function applyBoards(ttl: string, ops: Op[], o: ApplyOptions): { ttl: string; refs: Record<string, string>; problems: string[] } {
  const g = parse(ttl);
  const refs: Record<string, string> = { ...(o.refs ?? {}) };
  if (!Array.isArray(ops) || !ops.length) return { ttl, refs, problems: ["Nothing to change."] };
  if (ops.length > LIMIT.ops) return { ttl, refs, problems: [`At most ${LIMIT.ops} changes at a time.`] };
  if (!/^h-[a-z0-9]{4,40}$/.test(o.homeId)) return { ttl, refs, problems: ["A home id is needed to name new boards."] };
  const norm = NORMS[String(o.country ?? "").toUpperCase()]?.norm;

  const iriOf = (raw: unknown) => {
    const s = String(raw ?? "").trim();
    if (s.startsWith("$")) return refs[s.slice(1)] ?? "";
    if (/^https?:\/\//.test(s)) return s;
    // a bare id: the node whose IRI ends in it (ids are minted, unique in a home)
    return g.getSubjects(TYPE, null, null).map((t) => t.value).find((x) => tail(x) === s) ?? "";
  };
  const need = (raw: unknown, what: string, test: (iri: string) => boolean) => {
    const iri = iriOf(raw);
    if (!iri || !test(iri)) throw new BoardRefused(`No such ${what}: ${raw}.`);
    return iri;
  };
  const board = (raw: unknown) => need(raw, "board", (i) => isBoard(g, i));
  const rcd = (raw: unknown) => need(raw, "RCD", (i) => isRcd(g, i));
  const circuit = (raw: unknown) => need(raw, "circuit", (i) => is(g, i, C.circuit));
  // any space of the spatial rules (a room, a level, an outbuilding, a garden): where the spaces tool puts things
  const room = (raw: unknown) => need(raw, "room", (i) => g.getObjects(i, TYPE, null).some((t) => RULES.classes[t.value] || /Room$|Space$|Level$/.test(t.value)));
  const label = (s: unknown, what = "A name") => {
    const t = String(s ?? "").trim();
    if (!t || t.length > LIMIT.label) throw new BoardRefused(`${what} is 1 to ${LIMIT.label} characters.`);
    return t;
  };
  const int = (v: unknown, what: string, lo: number, hi: number) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi) throw new BoardRefused(`${what} is a whole number from ${lo} to ${hi}.`);
    return n;
  };
  const amps = (v: unknown, what = "A rating") => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0 || n > LIMIT.rating) throw new BoardRefused(`${what} is in amperes, up to ${LIMIT.rating}.`);
    return n;
  };
  const dec = (n: number) => literal(String(Math.round(n * 1000) / 1000), namedNode(XSD + "decimal"));
  const integer = (n: number) => literal(String(n), namedNode(XSD + "integer"));
  const bool = (b: boolean) => literal(String(b), namedNode(XSD + "boolean"));
  const put = (s: string, p: string, v: Quad["object"] | null) => {
    g.removeQuads(g.getQuads(s, p, null, null));
    if (v) g.addQuad(quad(namedNode(s), namedNode(p), v));
  };
  const add = (s: string, p: string, v: Quad["object"]) => g.addQuad(quad(namedNode(s), namedNode(p), v));
  const node = (kind: string) => `${INSTANCE}${o.homeId}/${kind}/${mint(kind)}`;
  const remember = (ref: string | undefined, iri: string) => { if (ref) refs[ref] = iri; };
  /** Where a board is, both ways (rec:locatedIn and the room's rec:isLocationOf), as the spaces write hasPart. */
  const locate = (b: string, roomIri: string | null) => {
    for (const old of g.getObjects(b, P.located, null)) g.removeQuads(g.getQuads(old, P.locationOf, b, null));
    put(b, P.located, roomIri ? namedNode(roomIri) : null);
    if (roomIri) add(roomIri, P.locationOf, namedNode(b));
  };
  const boardSize = (iri: string, rows: unknown, per: unknown) => {
    if (rows !== undefined) put(iri, P.rows, integer(int(rows, "Rows", 1, LIMIT.rows)));
    if (per !== undefined) put(iri, P.perRow, integer(int(per, "Modules per row", 4, LIMIT.perRow)));
  };
  const newBoard = (cls: string, op: { label?: string; rows?: Num; modulesPerRow?: Num; room?: string; ref?: string }, name?: string) => {
    if (subjectsOf(g, C.board).length + subjectsOf(g, C.cabinet).length >= LIMIT.boards) throw new BoardRefused(`At most ${LIMIT.boards} boards in a home.`);
    const iri = node("board");
    add(iri, TYPE, namedNode(cls));
    add(iri, LABEL, literal(label(op.label ?? name)));
    boardSize(iri, op.rows ?? 1, op.modulesPerRow ?? 13);
    if (op.room) locate(iri, room(op.room));
    remember(op.ref, iri);
    return iri;
  };
  const circuitType = (t: unknown) => {
    const key = String(t ?? "").replace(/^dhc:/, "");
    const local = CIRCUIT_TYPES[key] ?? (Object.values(CIRCUIT_TYPES).includes(key) ? key : "");
    if (!local) throw new BoardRefused(`A circuit's type is one of ${Object.keys(CIRCUIT_TYPES).join(", ")}.`);
    return DHC + local;
  };
  const rcdType = (t: unknown) => {
    const s = String(t ?? "").toUpperCase();
    if (!["AC", "A", "F", "B"].includes(s)) throw new BoardRefused("An RCD's type is AC, A, F or B.");
    return s;
  };
  const section = (v: unknown) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0.75 || n > 35) throw new BoardRefused("A cross-section is in mm², 0.75 to 35.");
    return n;
  };
  /** A circuit and its own breaker on `on`, below `below` (an RCD) when given. */
  const curve = (v: unknown) => {
    const s = String(v ?? "").toUpperCase();
    if (!CURVES.includes(s)) throw new BoardRefused("A breaker's trip curve is B, C or D.");
    return s;
  };
  /** The pro edge recounts a circuit's points from what hangs on it. */
  const countPoints = (c: string) => {
    const n = g.getSubjects(P.onCircuit, c, null).length;
    put(c, P.points, n ? integer(n) : null);
  };
  const newCircuit = (on: string, below: string | null, c: { label: string; type: string; rating: Num; section: Num; phase?: Num; points?: Num; appliance?: string; dedicated?: boolean; curve?: string; ref?: string }) => {
    const type = circuitType(c.type);
    if (!below && type !== FEED) throw new BoardRefused(`${label(c.label, "A circuit's name")} needs an RCD to be below; only a sub-board feed goes without.`);
    const name = label(c.label, "A circuit's name");
    const rating = amps(c.rating), phase = c.phase === undefined ? 1 : Number(c.phase);
    if (phase !== 1 && phase !== 3) throw new BoardRefused("A circuit is single-phase (1) or three-phase (3).");
    const iri = node("circuit"), brk = node("breaker");
    const poles = phase === 3 ? 3 : 1;
    add(brk, TYPE, namedNode(C.protection));
    add(brk, LABEL, literal(`${name} — ${rating} A`));
    add(brk, P.kind, literal("breaker"));
    add(brk, P.rating, dec(rating));
    add(brk, P.onBoard, namedNode(on));
    add(brk, P.modules, integer(MODULES_OF_POLES(poles)));
    if (poles !== 1) add(brk, P.poles, integer(poles));
    if (c.curve !== undefined) add(brk, P.curve, literal(curve(c.curve)));
    add(iri, TYPE, namedNode(C.circuit));
    add(iri, LABEL, literal(name));
    add(iri, P.type, namedNode(type));
    add(iri, P.rating, dec(rating));
    add(iri, P.section, dec(section(c.section)));
    add(iri, P.phase, integer(phase));
    const dedicated = c.dedicated ?? !["CircuitType_Lighting", "CircuitType_Socket"].includes(type.slice(DHC.length));
    add(iri, P.dedicated, bool(dedicated));
    if (c.points !== undefined && c.points !== null) add(iri, P.points, integer(int(c.points, "Points", 1, 99)));
    if (c.appliance) add(iri, P.appliance, literal(label(c.appliance, "An appliance")));
    if (norm) add(iri, P.governedBy, namedNode(norm));
    add(iri, P.protection, namedNode(brk));
    if (below) add(iri, P.protection, namedNode(below));
    remember(c.ref, iri);
    return iri;
  };
  const drop = (iri: string) => { g.removeQuads(g.getQuads(iri, null, null, null)); g.removeQuads(g.getQuads(null, null, iri, null)); };

  try {
    for (const [i, op] of ops.entries()) {
      const at = ops.length > 1 ? `Change ${i + 1} (${(op as { op?: string })?.op ?? "?"}): ` : "";
      try {
        switch (op?.op) {
          case "addBoard": newBoard(C.board, op); break;
          case "addSubBoard": {
            const parent = board(op.parent);
            const sub = newBoard(C.board, op);
            const f = op.feed ?? {};
            const feed = newCircuit(parent, null, {
              label: `${label(op.label)} — feed`, type: "sub_board_feed", rating: f.rating ?? 32, section: f.section ?? 10, phase: f.phase ?? 3, dedicated: true,
            });
            add(sub, P.fedBy, namedNode(feed));
            break;
          }
          case "addMeterCabinet": {
            if (subjectsOf(g, C.cabinet).length) throw new BoardRefused("The home has a meter cabinet already.");
            const mc = newBoard(C.cabinet, { rows: 5, modulesPerRow: 12, ...op }, "Meter cabinet");
            const kinds = op.fields ?? ["upper_connection", "meter", "apz"];
            for (const k of kinds) {
              const cls = FIELDS[k];
              if (!cls) throw new BoardRefused(`A field is one of ${Object.keys(FIELDS).join(", ")}.`);
              const f = node("field");
              add(f, TYPE, namedNode(cls));
              add(f, LABEL, literal(k.replace("_", " ")));
              add(mc, P.hasPart, namedNode(f));
            }
            break;
          }
          case "setBoard": {
            const b = board(op.board);
            if (op.label !== undefined) put(b, LABEL, literal(label(op.label)));
            boardSize(b, op.rows, op.modulesPerRow);
            if (op.room !== undefined) locate(b, op.room ? room(op.room) : null);
            const items = readBoards(write(g)).boards.find((x) => x.iri === b)!;
            if (items.used > items.capacity) throw new BoardRefused(`${items.label} would hold ${items.used} modules in ${items.capacity}.`);
            for (const it of items.items) {
              if (it.row !== undefined && (it.row > items.rows || (it.slot ?? 1) + it.modules - 1 > items.modulesPerRow)) {
                throw new BoardRefused(`${it.label} sits outside ${items.rows} × ${items.modulesPerRow}; move it first.`);
              }
            }
            break;
          }
          case "addRcd": {
            const b = board(op.board);
            const poles = op.poles === undefined ? 2 : Number(op.poles);
            if (poles !== 2 && poles !== 4) throw new BoardRefused("An RCD has 2 or 4 poles.");
            const r = node("rcd");
            const rating = amps(op.rating), sens = op.sensitivity === undefined ? 30 : Number(op.sensitivity), type = rcdType(op.type);
            if (![10, 30, 100, 300, 500].includes(sens)) throw new BoardRefused("An RCD's sensitivity is 10, 30, 100, 300 or 500 mA.");
            add(r, TYPE, namedNode(C.rcd));
            add(r, LABEL, literal(op.label ? label(op.label) : `RCD ${rating} A ${sens} mA type ${type}`));
            add(r, P.rating, dec(rating));
            add(r, P.sensitivity, dec(sens));
            add(r, P.rcdType, literal(type));
            add(r, P.onBoard, namedNode(b));
            add(r, P.modules, integer(poles));
            if (poles !== 2) add(r, P.poles, integer(poles));
            remember(op.ref, r);
            break;
          }
          case "setRcd": {
            const r = rcd(op.rcd);
            if (op.label !== undefined) put(r, LABEL, literal(label(op.label)));
            if (op.rating !== undefined) put(r, P.rating, dec(amps(op.rating)));
            if (op.sensitivity !== undefined) {
              const s = Number(op.sensitivity);
              if (![10, 30, 100, 300, 500].includes(s)) throw new BoardRefused("An RCD's sensitivity is 10, 30, 100, 300 or 500 mA.");
              put(r, P.sensitivity, dec(s));
            }
            if (op.type !== undefined) put(r, P.rcdType, literal(rcdType(op.type)));
            break;
          }
          case "addDevice": {
            const b = board(op.board);
            const d = DEVICES[op.kind];
            if (!d) throw new BoardRefused(`A device is one of ${Object.keys(DEVICES).join(", ")}.`);
            const iri = node(op.kind === "main_breaker" ? "main" : op.kind.split("_")[0]);
            add(iri, TYPE, namedNode(d.cls));
            add(iri, LABEL, literal(label(op.label)));
            add(iri, P.onBoard, namedNode(b));
            add(iri, P.modules, integer(op.modules === undefined ? d.modules : int(op.modules, "Modules", 0, 12)));
            if (PROTECTION_KINDS.has(op.kind)) add(iri, P.kind, literal(op.kind));
            if (op.rating !== undefined) add(iri, P.rating, dec(amps(op.rating)));
            if (op.sensitivity !== undefined) add(iri, P.sensitivity, dec(Number(op.sensitivity)));
            if (op.kind === "unidentified") add(iri, P.toVerify, bool(true));
            remember(op.ref, iri);
            break;
          }
          case "addCircuit": {
            if (op.rcd) { const r = rcd(op.rcd); newCircuit(str(g, r, P.onBoard) ?? board(op.board), r, op); }
            else newCircuit(board(op.board), null, op);
            break;
          }
          case "setCircuit": {
            const c = circuit(op.circuit);
            if (op.label !== undefined) {
              const name = label(op.label, "A circuit's name");
              put(c, LABEL, literal(name));
              for (const b of breakersOf(g, c)) put(b, LABEL, literal(`${name} — ${num(g, b, P.rating) ?? "?"} A`));
            }
            if (op.type !== undefined) {
              const t = circuitType(op.type);
              if (t === FEED || str(g, c, P.type) === FEED) throw new BoardRefused("A sub-board feed is made with its sub-board, and stays one.");
              put(c, P.type, namedNode(t));
            }
            if (op.rating !== undefined) {
              const a = amps(op.rating);
              put(c, P.rating, dec(a));
              for (const b of breakersOf(g, c)) { put(b, P.rating, dec(a)); put(b, LABEL, literal(`${nameOf(g, c)} — ${a} A`)); }
            }
            if (op.section !== undefined) put(c, P.section, dec(section(op.section)));
            if (op.phase !== undefined) {
              const ph = Number(op.phase);
              if (ph !== 1 && ph !== 3) throw new BoardRefused("A circuit is single-phase (1) or three-phase (3).");
              put(c, P.phase, integer(ph));
              for (const b of breakersOf(g, c)) { put(b, P.poles, ph === 3 ? integer(3) : null); put(b, P.modules, integer(ph === 3 ? 3 : 1)); }
            }
            if (op.points !== undefined) put(c, P.points, op.points === null ? null : integer(int(op.points, "Points", 1, 99)));
            if (op.appliance !== undefined) put(c, P.appliance, op.appliance ? literal(label(op.appliance, "An appliance")) : null);
            if (op.dedicated !== undefined) put(c, P.dedicated, bool(Boolean(op.dedicated)));
            if (op.curve !== undefined) { const k = curve(op.curve); for (const b of breakersOf(g, c)) put(b, P.curve, literal(k)); }
            break;
          }
          case "addEndpoint": {
            const c = circuit(op.circuit);
            if (str(g, c, P.type) === FEED) throw new BoardRefused("A sub-board feed feeds its board, nothing else.");
            let n: string;
            if (op.device) {
              n = iriOf(op.device);
              if (!n || (!g.countQuads(n, P.fn, null, null) && !is(g, n, C.point))) throw new BoardRefused(`No such device: ${op.device}.`);
            } else {
              const kind = String(op.kind ?? "");
              if (!ENDPOINT_KINDS.includes(kind)) throw new BoardRefused(`A point is one of ${ENDPOINT_KINDS.join(", ")}, or an existing device.`);
              n = node("point");
              add(n, TYPE, namedNode(C.point));
              add(n, LABEL, literal(label(op.label ?? kind)));
              add(n, P.pointKind, literal(kind));
              if (op.function) {
                const f = FUNCTIONS.find((x) => x.code === op.function && x.level === 3);
                if (!f) throw new BoardRefused(`${op.function} is no device type of the functions.`);
                add(n, P.fn, namedNode(FUNCTIONS_IRI + f.code.replace(/\//g, "-")));
              }
              if (op.room) {
                const r = room(op.room);
                add(n, P.located, namedNode(r));
                add(r, P.locationOf, namedNode(n));
              }
            }
            const was = str(g, n, P.onCircuit);
            put(n, P.onCircuit, namedNode(c));
            if (was && was !== c) countPoints(was);
            countPoints(c);
            remember(op.ref, n);
            break;
          }
          case "moveEndpoint": {
            const n = iriOf(op.item), was = n && str(g, n, P.onCircuit);
            if (!was) throw new BoardRefused(`${op.item} hangs on no circuit.`);
            const c = circuit(op.circuit);
            if (str(g, c, P.type) === FEED) throw new BoardRefused("A sub-board feed feeds its board, nothing else.");
            put(n, P.onCircuit, namedNode(c));
            countPoints(was); countPoints(c);
            break;
          }
          case "removeEndpoint": {
            const n = iriOf(op.item), was = n && str(g, n, P.onCircuit);
            if (!was) throw new BoardRefused(`${op.item} hangs on no circuit.`);
            put(n, P.onCircuit, null);
            if (is(g, n, C.point) && !g.countQuads(n, P.fn, null, null)) drop(n);
            countPoints(was);
            break;
          }
          case "moveCircuit": {
            const c = circuit(op.circuit), r = rcd(op.rcd);
            if (str(g, c, P.type) === FEED) throw new BoardRefused("A sub-board feed is not below an RCD.");
            for (const old of g.getObjects(c, P.protection, null).map((t) => t.value).filter((p) => isRcd(g, p))) {
              g.removeQuads(g.getQuads(c, P.protection, old, null));
            }
            add(c, P.protection, namedNode(r));
            const on = str(g, r, P.onBoard);
            for (const b of breakersOf(g, c)) {
              if (on && str(g, b, P.onBoard) !== on) { put(b, P.onBoard, namedNode(on)); put(b, P.row, null); put(b, P.slot, null); }
            }
            break;
          }
          case "place": {
            let n = iriOf(op.item);
            if (n && is(g, n, C.circuit)) n = breakersOf(g, n)[0] ?? "";
            if (!n || !str(g, n, P.onBoard)) throw new BoardRefused(`${op.item} is nothing on a board.`);
            put(n, P.row, null); put(n, P.slot, null);
            if (op.row === null || op.row === undefined) break;
            const b = str(g, n, P.onBoard)!;
            const rows = num(g, b, P.rows) ?? 1, per = num(g, b, P.perRow) ?? 13;
            const r = int(op.row, "The row", 1, rows);
            const width = Math.max(1, num(g, n, P.modules) ?? 1);
            const s = int(op.slot ?? 1, "The slot", 1, per);
            if (s + width - 1 > per) throw new BoardRefused(`${width} module(s) from slot ${s} do not fit a row of ${per}.`);
            for (const other of g.getSubjects(P.onBoard, b, null).map((t) => t.value)) {
              if (other === n || num(g, other, P.row) !== r) continue;
              const os = num(g, other, P.slot) ?? 1, ow = Math.max(1, num(g, other, P.modules) ?? 1);
              if (s <= os + ow - 1 && os <= s + width - 1) throw new BoardRefused(`Row ${r}, slot ${os}–${os + ow - 1} is taken by ${nameOf(g, other)}.`);
            }
            add(n, P.row, integer(r));
            add(n, P.slot, integer(s));
            break;
          }
          case "remove": {
            const n = iriOf(op.item);
            if (!n) throw new BoardRefused(`No such item: ${op.item}.`);
            if (isBoard(g, n)) {
              const on = g.getSubjects(P.onBoard, n, null).length;
              if (on) throw new BoardRefused(`${nameOf(g, n)} still holds ${on} item(s); remove or move them first.`);
              const feed = str(g, n, P.fedBy);
              for (const f of g.getObjects(n, P.hasPart, null).map((t) => t.value)) drop(f);
              drop(n);
              if (feed) { for (const b of breakersOf(g, feed)) drop(b); drop(feed); }
            } else if (isRcd(g, n)) {
              const below = g.getSubjects(P.protection, n, null).length;
              if (below) throw new BoardRefused(`${below} circuit(s) are below ${nameOf(g, n)}; move or remove them first.`);
              drop(n);
            } else if (is(g, n, C.circuit)) {
              const feeds = g.getSubjects(P.fedBy, n, null)[0]?.value;
              if (feeds) throw new BoardRefused(`${nameOf(g, n)} feeds ${nameOf(g, feeds)}; remove that board instead.`);
              for (const b of breakersOf(g, n)) drop(b);
              for (const p of g.getSubjects(DHP + "onCircuit", n, null).map((t) => t.value)) put(p, DHP + "onCircuit", null);
              drop(n);
            } else if (str(g, n, P.onBoard)) {
              const of = [...g.getSubjects(P.protection, n, null)];
              if (of.length) throw new BoardRefused(`${nameOf(g, n)} is ${nameOf(g, of[0].value)}'s breaker; remove the circuit instead.`);
              drop(n);
            } else throw new BoardRefused(`${op.item} is no board, RCD, device or circuit.`);
            break;
          }
          case "assignArticle": {
            let n = iriOf(op.item);
            if (n && is(g, n, C.circuit)) n = breakersOf(g, n)[0] ?? "";
            if (!n || !(isBoard(g, n) || str(g, n, P.onBoard))) throw new BoardRefused(`${op.item} is no board or item on one.`);
            if (!op.seller) { put(n, P.partner, null); put(n, P.reference, null); break; }
            put(n, P.partner, literal(label(op.seller, "A seller")));
            put(n, P.reference, literal(label(op.reference, "A reference")));
            break;
          }
          default: throw new BoardRefused(`${(op as { op?: string })?.op ?? "?"} is not a change: addBoard, addSubBoard, addMeterCabinet, setBoard, addRcd, setRcd, addDevice, addCircuit, setCircuit, moveCircuit, place, remove, assignArticle, addEndpoint, moveEndpoint or removeEndpoint.`);
        }
      } catch (e) {
        if (e instanceof BoardRefused) throw new BoardRefused(at + e.message);
        throw e;
      }
    }
  } catch (e) {
    if (e instanceof BoardRefused) return { ttl, refs, problems: [e.message] };
    throw e;
  }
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

/* ------------------------------------------------------------ templates -- */

const FIELD_KEY: Record<string, string> = Object.fromEntries(Object.entries(FIELDS).map(([k, v]) => [v, k]));

/**
 * A board template (ADR 0017, its graph's Turtle) as ops that build it: the
 * main board, its RCDs and circuits, its sub-boards with their feeds and
 * their own RCDs and circuits, the meter cabinet with its fields, then every
 * item placed row by row (each RCD followed by its circuits' breakers). An
 * item that does not fit is left unplaced, and a finding says so.
 * `main`: build onto this existing board instead of a new one.
 */
export function templateOps(templateTtl: string, template: string, lang: "en" | "de" | "fr" = "en", main?: string, room?: string): Op[] {
  const g = parse(templateTtl);
  if (!is(g, template, DHT + "BoardTemplate")) throw new BoardRefused(`No template ${template} in that edition.`);
  const labelIn = (iri: string) => {
    const ls = g.getObjects(iri, LABEL, null) as Array<{ value: string; language?: string }>;
    return (ls.find((l) => l.language === lang) ?? ls.find((l) => l.language === "en") ?? ls[0])?.value ?? tail(iri);
  };
  const pos = (iri: string) => num(g, iri, DHT + "position") ?? 0;
  const sorted = (xs: string[]) => xs.sort((a, b) => pos(a) - pos(b));
  const objs = (s: string, p: string) => g.getObjects(s, p, null).map((t) => t.value);
  const ref = (iri: string) => `t${tail(iri).replace(/[^a-z0-9]/gi, "")}`;
  const ops: Op[] = [];
  const mainRef = main ?? "$main";
  if (!main) {
    ops.push({ op: "addBoard", label: labelIn(template).replace(/\s*\((unverified|ungeprüft|non vérifié)\)\s*$/i, ""),
      rows: num(g, template, DHT + "rows") ?? 2, modulesPerRow: num(g, template, DHT + "modulesPerRow") ?? 13, ...(room ? { room } : {}), ref: "main" });
  }
  const boards = sorted(objs(template, DHT + "hasBoard"));
  const boardRef = (b: string | undefined) => (b ? `$${ref(b)}` : mainRef);
  // sub-boards first need their feeds, which the template lists as circuits
  for (const b of boards) {
    if (is(g, b, DHC + "MeterCabinet")) {
      ops.push({ op: "addMeterCabinet", label: labelIn(b), rows: num(g, b, DHT + "rows"), modulesPerRow: num(g, b, DHT + "modulesPerRow"),
        fields: sorted(objs(b, P.hasPart)).map((f) => FIELD_KEY[objs(f, TYPE).find((t) => FIELD_KEY[t]) ?? ""] ?? "distribution"), ref: ref(b) });
      continue;
    }
    const feed = objs(b, DHT + "fedBy")[0];
    ops.push({ op: "addSubBoard", parent: boardRef(feed ? objs(feed, DHT + "onBoard")[0] : undefined), label: labelIn(b),
      rows: num(g, b, DHT + "rows"), modulesPerRow: num(g, b, DHT + "modulesPerRow"),
      feed: feed ? { rating: num(g, feed, P.rating), section: num(g, feed, P.section), phase: num(g, feed, P.phase) } : undefined, ref: ref(b) });
  }
  const rcds = sorted(objs(template, DHT + "hasRCD"));
  for (const r of rcds) {
    ops.push({ op: "addRcd", board: boardRef(objs(r, DHT + "onBoard")[0]), label: labelIn(r), rating: num(g, r, P.rating) ?? 40,
      sensitivity: num(g, r, P.sensitivity) ?? 30, type: str(g, r, P.rcdType) ?? "A", ref: ref(r) });
  }
  for (const c of sorted(objs(template, DHT + "hasCircuit"))) {
    const t = str(g, c, P.type) ?? "";
    if (t === FEED) continue;                                   // made with its sub-board
    const below = objs(c, P.protection)[0];
    ops.push({ op: "addCircuit", rcd: below ? `$${ref(below)}` : undefined, board: below ? undefined : boardRef(objs(c, DHT + "onBoard")[0]),
      label: labelIn(c), type: t.slice(DHC.length), rating: num(g, c, P.rating) ?? 16, section: num(g, c, P.section) ?? 2.5,
      phase: num(g, c, P.phase) ?? 1, points: num(g, c, P.points), appliance: str(g, c, DHT + "appliance"),
      dedicated: str(g, c, P.dedicated) === "true", ref: ref(c) });
  }
  return ops;
}

/**
 * Place every unplaced item of each board row by row, from the first free
 * slot: an RCD, then the breakers of the circuits below it; the rest after.
 * Returns the ops (place); what does not fit stays unplaced.
 */
export function layoutOps(ttl: string, boardIds?: string[]): Op[] {
  const b = readBoards(ttl);
  const ops: Op[] = [];
  for (const board of b.boards) {
    if (boardIds && !boardIds.includes(board.id) && !boardIds.includes(board.iri)) continue;
    const taken: boolean[][] = Array.from({ length: board.rows }, () => Array(board.modulesPerRow).fill(false));
    for (const it of board.items) if (it.row && it.slot) for (let k = 0; k < it.modules; k++) if (taken[it.row - 1]) taken[it.row - 1][it.slot - 1 + k] = true;
    const order: Item[] = [];
    const loose = board.items.filter((i) => !i.row && i.modules > 0);
    for (const r of loose.filter((i) => i.kind === "rcd")) {
      order.push(r);
      const below = new Set(b.rcds.find((x) => x.iri === r.iri)?.circuits ?? []);
      order.push(...loose.filter((i) => i.circuit && below.has(i.circuit)));
    }
    order.push(...loose.filter((i) => !order.includes(i)));
    let row = 0, slot = 0;
    for (const it of order) {
      // the first place from (row, slot) on where it fits
      let placed = false;
      for (let r = row; r < board.rows && !placed; r++) {
        for (let s = r === row ? slot : 0; s + it.modules <= board.modulesPerRow; s++) {
          if (taken[r].slice(s, s + it.modules).some(Boolean)) continue;
          for (let k = 0; k < it.modules; k++) taken[r][s + k] = true;
          ops.push({ op: "place", item: it.iri, row: r + 1, slot: s + 1 });
          row = r; slot = s + it.modules; placed = true;
          break;
        }
      }
    }
  }
  return ops;
}

/* ------------------------------------------------------------- findings -- */

export interface Finding {
  severity: "error" | "warning" | "info"; rule: string; item: string; label: string; message: string;
  /** A house rule of DHC's practice: its version (schema/practice/practice.ttl). */
  practice?: string;
}

const TEXT: Record<string, Record<"en" | "de" | "fr", string>> = {
  full: { en: "{label} holds {used} modules in {cap}.", de: "{label} hat {used} Teilungseinheiten auf {cap} Plätzen.", fr: "{label} compte {used} modules pour {cap} places." },
  noRcd: { en: "{label} is below no RCD.", de: "{label} liegt hinter keinem FI-Schutzschalter.", fr: "{label} n'est protégé par aucun différentiel." },
  rcdCount: { en: "{n} circuits are below {label}; a 30 mA RCD takes at most {max}.", de: "{n} Stromkreise liegen hinter {label}; ein 30-mA-FI nimmt höchstens {max}.", fr: "{n} circuits sont en aval de {label} ; un différentiel 30 mA en prend au plus {max}." },
  unfed: { en: "{label} is fed by no circuit.", de: "{label} wird von keinem Stromkreis gespeist.", fr: "{label} n'est alimenté par aucun circuit." },
  unplaced: { en: "{label} has {n} item(s) not placed on a row yet.", de: "{label} hat {n} Gerät(e), die noch keinem Platz zugeordnet sind.", fr: "{label} a {n} appareil(s) pas encore placé(s)." },
  toVerify: { en: "{label}: a value was not read; the checks cannot speak to it.", de: "{label}: ein Wert wurde nicht erfasst; die Prüfungen können dazu nichts sagen.", fr: "{label} : une valeur n'a pas été relevée ; les contrôles ne peuvent rien en dire." },
  endpointCircuit: { en: "{label} hangs on {circuit}, a {type} circuit, which does not suit it.", de: "{label} hängt an {circuit}, einem Stromkreis der Art {type}, der dafür nicht passt.", fr: "{label} est sur {circuit}, un circuit de type {type}, qui ne lui convient pas." },
  noCabinet: { en: "There is no meter cabinet yet (VDE-AR-N 4100).", de: "Es gibt noch keinen Zählerschrank (VDE-AR-N 4100).", fr: "Il n'y a pas encore d'armoire de comptage (VDE-AR-N 4100)." },
};
const fill = (text: string, kw: Record<string, string | number>) => text.replace(/\{(\w+)\}/g, (_, k) => String(kw[k] ?? ""));
const say = (key: string, lang: "en" | "de" | "fr", kw: Record<string, string | number>) => fill(TEXT[key][lang], kw);

/**
 * The findings of a home's boards besides the norm's shapes (which the caller
 * runs). Structural: a board over capacity, a circuit without an RCD, an RCD
 * with more circuits than NF C 15-100 allows (France), a sub-board without its
 * feed, items not placed, values to verify, and in Germany a missing meter
 * cabinet once there is a board. Then DHC's house rules (practice.ttl), as
 * warnings: their numbers and words come from the practice in force.
 */
export function boardFindings(ttl: string, lang: "en" | "de" | "fr" = "en", country = ""): Finding[] {
  const b = readBoards(ttl);
  const out: Finding[] = [];
  const add = (severity: Finding["severity"], rule: string, item: string, label: string, key: string, kw: Record<string, string | number> = {}) =>
    out.push({ severity, rule, item, label, message: say(key, lang, { label, ...kw }) });
  // the main board: the first board no circuit feeds; any other unfed board is an error
  const main = b.boards.find((x) => x.kind === "board" && !x.fedBy);
  for (const board of b.boards) {
    if (board.kind === "cabinet") continue;
    const isSub = Boolean(board.fedBy);
    if (!isSub && board !== main) add("error", "sub-board-feed", board.id, board.label, "unfed");
    if (board.used > board.capacity) add("error", "board-full", board.id, board.label, "full", { used: board.used, cap: board.capacity });
    const unplaced = board.items.filter((i) => !i.row && i.modules > 0).length;
    if (unplaced) add("info", "unplaced", board.id, board.label, "unplaced", { n: unplaced });
  }
  for (const c of b.circuits) {
    if (!c.rcd && c.type !== "sub_board_feed") add("error", "circuit-rcd", c.id, c.label, "noRcd");
    if (c.toVerify) add("info", "to-verify", c.id, c.label, "toVerify");
    for (const e of c.endpoints) {
      // a device type names the circuits it may hang on; as found may differ: a warning
      const fits = e.functions.map((f) => FUNCTIONS.find((x) => x.code === f)?.circuits).filter((x): x is string[] => Boolean(x));
      if (c.type && fits.length && !fits.some((list) => list.includes(c.type!))) {
        add("warning", "endpoint-circuit", e.id, e.label, "endpointCircuit", { circuit: c.label, type: c.type });
      }
    }
  }
  if (country === "FR") {
    for (const r of b.rcds) if ((r.sensitivity ?? 999) <= 30 && r.circuits.length > RCD_CIRCUITS) {
      add("warning", "rcd-circuits", r.id, r.label, "rcdCount", { n: r.circuits.length, max: RCD_CIRCUITS });
    }
  }
  if (country === "DE" && b.boards.some((x) => x.kind === "board") && !b.boards.some((x) => x.kind === "cabinet")) {
    add("info", "meter-cabinet", "", "", "noCabinet");
  }
  out.push(...practiceFindings(b, lang));
  return out;
}

/** DHC's house rules over a home's boards: warnings, with the practice's version. */
export function practiceFindings(b: Boards, lang: "en" | "de" | "fr" = "en", practice = PRACTICE): Finding[] {
  const out: Finding[] = [];
  const boards = b.boards.filter((x) => x.kind === "board");
  for (const r of practice.rules) {
    const warn = (item: string, label: string, kw: Record<string, string | number> = {}) =>
      out.push({ severity: "warning", rule: `dhe:${r.id}`, item, label, message: fill(r.message[lang], { label, ...kw }), practice: practice.version });
    switch (r.check) {
      case "spareModules": {
        const min = r.params.minFraction ?? 0.2;
        for (const x of boards) {
          const free = x.capacity - x.used;
          if (x.capacity && free >= 0 && free / x.capacity < min) warn(x.id, x.label, { free, cap: x.capacity, need: Math.ceil(min * x.capacity) });
        }
        break;
      }
      case "surgeProtector":
        for (const x of boards) if (x.items.length && !x.items.some((i) => i.kind === "surge_protector")) warn(x.id, x.label);
        break;
      case "rcdCircuits": {
        const max = r.params.max ?? 8;
        for (const rcd of b.rcds) if (rcd.circuits.length > max) warn(rcd.id, rcd.label, { n: rcd.circuits.length, max });
        break;
      }
      case "lightingSpread":
        for (const x of boards) {
          const rcds = b.rcds.filter((rcd) => x.items.some((i) => i.id === rcd.id));
          const lights = b.circuits.filter((c) => c.board === x.id && c.type === "lighting" && c.rcd);
          const on = new Set(lights.map((c) => c.rcd));
          if (rcds.length > 1 && lights.length > 1 && on.size === 1) warn(x.id, x.label, { rcd: rcds.find((rcd) => on.has(rcd.id))?.label ?? "" });
        }
        break;
      case "boardCircuits": {
        const max = r.params.max ?? 24;
        for (const x of boards) {
          const n = b.circuits.filter((c) => c.board === x.id).length;
          if (n > max) warn(x.id, x.label, { n, max });
        }
        break;
      }
    }
  }
  return out;
}
