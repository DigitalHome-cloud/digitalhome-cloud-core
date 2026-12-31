/**
 * The devices of a home's configuration graph (darkfactory ADR 0029): what is
 * in each room and what it does — a light, a socket, a sensor, a TV, a router
 * — as recorded on a phone walking through the house (the baseline) or added
 * in the circuit designer and by claude.ai.
 *
 * A device is one node, typed with the class of each function it has (the
 * function vocabulary, schema/skos/capture-functions.ttl), located in a space
 * both ways (rec:locatedIn, rec:isLocationOf, as the boards), with the
 * concepts picked (dhp:function), notes, a barcode and an article. The unit of
 * the home's inventory it is (darkfactory ADR 0032) is REC's: rec:assetTag (the
 * unit's id) and rec:serialNumber. A device
 * with several functions stays one node. What feeds it is the board's business
 * (dhp:onCircuit, board-shared addEndpoint), as the pro edge's points.
 *
 *   readDevices(ttl)               the devices, with room, functions, circuit
 *   applyDevices(ttl, ops, o)      edits as ops → the new Turtle, or the problems
 *
 * Pure (n3 only). Only device facts are touched.
 */
import { RULES } from "../spatial-shared/rules.generated";
import { FUNCTIONS, FUNCTIONS_IRI, type FunctionConcept } from "../capture-shared/functions.generated";
import { DataFactory, Parser, Store, Writer, type Quad } from "n3";

const { namedNode, literal, quad } = DataFactory;
const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const RDFS = "http://www.w3.org/2000/01/rdf-schema#";
const DHC = "https://digitalhome.cloud/ontology#";
const DHP = "https://digitalhome.cloud/pro#";
const REC = "https://w3id.org/rec#";
const BRICK = "https://brickschema.org/schema/Brick#";
const S223 = "http://data.ashrae.org/standard223#";
const TYPE = RDF + "type", LABEL = RDFS + "label";
export const INSTANCE = "https://digitalhome.cloud/instance/";
const PREFIXES = { rdf: RDF, rdfs: RDFS, dhc: DHC, dhp: DHP, rec: REC, brick: BRICK, s223: S223, dhf: FUNCTIONS_IRI };
const P = {
  fn: DHP + "function", notes: RDFS + "comment", barcode: DHP + "barcode", partner: DHP + "partner", reference: DHP + "reference",
  assetTag: REC + "assetTag", serial: REC + "serialNumber",
  located: REC + "locatedIn", locationOf: REC + "isLocationOf", onCircuit: DHP + "onCircuit", kind: DHP + "kind", toVerify: DHP + "toVerify",
};
const POINT = DHP + "Point";
const LONG: Record<string, string> = { "brick:": BRICK, "rec:": REC, "dhc:": DHC, "s223:": S223 };
const long = (c: string) => { for (const [p, l] of Object.entries(LONG)) if (c.startsWith(p)) return l + c.slice(p.length); return c; };
const LIMIT = { ops: 300, label: 80, notes: 2000, functions: 6, barcode: 64, unit: 64 };

export const BY_CODE: Record<string, FunctionConcept> = Object.fromEntries(FUNCTIONS.map((f) => [f.code, f]));
const conceptIri = (code: string) => FUNCTIONS_IRI + code.replace(/\//g, "-");
const codeOf = (iri: string) => FUNCTIONS.find((f) => conceptIri(f.code) === iri)?.code;

export interface Device {
  iri: string; id: string; label: string; types: string[];
  /** The function concepts picked (codes), level 3 or "other" with its text. */
  functions: string[]; room?: { iri: string; label: string };
  notes?: string; barcode?: string; article?: { seller: string; reference: string };
  /** The circuit it hangs on (board-shared), and the pro edge's end-point kind. */
  circuit?: string; kind?: string; toVerify?: boolean;
  /** The unit of the home's inventory it is: the unit's id (rec:assetTag) and serial (rec:serialNumber). */
  unit?: { id: string; serial?: string };
}

const parse = (ttl: string) => new Store(new Parser().parse(ttl ?? ""));
const tail = (iri: string) => iri.slice(Math.max(iri.lastIndexOf("/"), iri.lastIndexOf("#")) + 1);
const str = (g: Store, s: string, p: string) => g.getObjects(s, p, null)[0]?.value;
const nameOf = (g: Store, iri: string) => str(g, iri, LABEL) || tail(iri);
const isDevice = (g: Store, iri: string) => g.countQuads(iri, P.fn, null, null) > 0 || g.countQuads(iri, TYPE, POINT, null) > 0;
const short = (iri: string) => { for (const [p, l] of Object.entries(LONG)) if (iri.startsWith(l)) return p + iri.slice(l.length); return iri; };

/** The devices of a configuration graph: everything with a function, and the pro edge's points. */
export function readDevices(ttl: string): Device[] {
  const g = parse(ttl);
  const iris = new Set([...g.getSubjects(P.fn, null, null), ...g.getSubjects(TYPE, POINT, null)].map((t) => t.value));
  return [...iris].map((iri) => {
    const d: Device = {
      iri, id: tail(iri), label: nameOf(g, iri), types: g.getObjects(iri, TYPE, null).map((t) => short(t.value)),
      functions: g.getObjects(iri, P.fn, null).map((t) => (t.termType === "Literal" ? `other:${t.value}` : codeOf(t.value) ?? tail(t.value))),
    };
    const room = str(g, iri, P.located); if (room) d.room = { iri: room, label: nameOf(g, room) };
    for (const [k, p] of [["notes", P.notes], ["barcode", P.barcode], ["kind", P.kind]] as const) { const v = str(g, iri, p); if (v) d[k] = v; }
    const seller = str(g, iri, P.partner), reference = str(g, iri, P.reference); if (seller && reference) d.article = { seller, reference };
    const c = str(g, iri, P.onCircuit); if (c) d.circuit = tail(c);
    if (str(g, iri, P.toVerify) === "true") d.toVerify = true;
    const unit = str(g, iri, P.assetTag), serial = str(g, iri, P.serial);
    if (unit) d.unit = { id: unit, ...(serial ? { serial } : {}) };
    return d;
  }).sort((a, b) => (a.room?.label ?? "~").localeCompare(b.room?.label ?? "~") || a.label.localeCompare(b.label));
}

export class DeviceRefused extends Error {}

const mint = (kind: string) => {
  const a = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < 8; i++) s += a[Math.floor(Math.random() * a.length)];
  return `${kind}-${s}`;
};

/** The unit of the inventory a device is: its id, and its serial when it has one. */
type Unit = { id: string; serial?: string };

/** A function: a level-3 code of the vocabulary, or "other:<text>" (its class then comes from `cls`, else brick:Equipment). */
type Fn = string;
export type DeviceOp =
  | { op: "addRoomDevice"; label: string; room?: string; functions: Fn[]; cls?: string; notes?: string; barcode?: string;
      article?: { seller: string; reference: string }; toVerify?: boolean; unit?: Unit; ref?: string }
  | { op: "setRoomDevice"; device: string; label?: string; room?: string | null; functions?: Fn[]; notes?: string | null; barcode?: string | null;
      article?: { seller: string; reference: string } | null; toVerify?: boolean; unit?: Unit | null }
  | { op: "removeRoomDevice"; device: string };

export interface DeviceOptions { homeId: string; refs?: Record<string, string> }

export const DEVICE_OPS = ["addRoomDevice", "setRoomDevice", "removeRoomDevice"];
export const isDeviceOp = (op: unknown): op is DeviceOp => DEVICE_OPS.includes(String((op as { op?: string })?.op));

/** All or nothing, as the boards and the spaces: the first op refused stops it. */
export function applyDevices(ttl: string, ops: DeviceOp[], o: DeviceOptions): { ttl: string; refs: Record<string, string>; problems: string[] } {
  const g = parse(ttl);
  const refs: Record<string, string> = { ...(o.refs ?? {}) };
  if (!Array.isArray(ops) || !ops.length) return { ttl, refs, problems: ["Nothing to change."] };
  if (ops.length > LIMIT.ops) return { ttl, refs, problems: [`At most ${LIMIT.ops} changes at a time.`] };
  if (!/^h-[a-z0-9]{4,40}$/.test(o.homeId)) return { ttl, refs, problems: ["A home id is needed to name new devices."] };

  const iriOf = (raw: unknown) => {
    const s = String(raw ?? "").trim();
    if (s.startsWith("$")) return refs[s.slice(1)] ?? "";
    if (/^https?:\/\//.test(s)) return s;
    return g.getSubjects(TYPE, null, null).map((t) => t.value).find((x) => tail(x) === s) ?? "";
  };
  const device = (raw: unknown) => {
    const iri = iriOf(raw);
    if (!iri || !isDevice(g, iri)) throw new DeviceRefused(`No such device: ${raw}.`);
    return iri;
  };
  const room = (raw: unknown) => {
    const iri = iriOf(raw);
    if (!iri || !g.getObjects(iri, TYPE, null).some((t) => RULES.classes[t.value] || /Room$|Space$|Level$/.test(t.value))) throw new DeviceRefused(`No such room: ${raw}.`);
    return iri;
  };
  const text = (s: unknown, what: string, max: number) => {
    const t = String(s ?? "").trim();
    if (!t || t.length > max) throw new DeviceRefused(`${what} is 1 to ${max} characters.`);
    return t;
  };
  const put = (s: string, p: string, v: Quad["object"] | null) => {
    g.removeQuads(g.getQuads(s, p, null, null));
    if (v) g.addQuad(quad(namedNode(s), namedNode(p), v));
  };
  const add = (s: string, p: string, v: Quad["object"]) => g.addQuad(quad(namedNode(s), namedNode(p), v));
  const locate = (d: string, r: string | null) => {
    for (const old of g.getObjects(d, P.located, null)) g.removeQuads(g.getQuads(old, P.locationOf, d, null));
    put(d, P.located, r ? namedNode(r) : null);
    if (r) add(r, P.locationOf, namedNode(d));
  };
  /** The functions as concepts and the classes they bring; "other:<text>" keeps its text. */
  const functions = (fs: unknown, cls?: string) => {
    if (!Array.isArray(fs) || !fs.length || fs.length > LIMIT.functions) throw new DeviceRefused(`A device has 1 to ${LIMIT.functions} functions.`);
    const concepts: Quad["object"][] = [], classes = new Set<string>();
    for (const f of fs) {
      const s = String(f ?? "").trim();
      if (s.startsWith("other:")) { concepts.push(literal(text(s.slice(6), "Another function", LIMIT.label))); continue; }
      const c = BY_CODE[s];
      if (!c || c.level !== 3) throw new DeviceRefused(`${s} is no device type; pick one of the functions, or other:<what it is>.`);
      concepts.push(namedNode(conceptIri(c.code)));
      classes.add(long(c.class!));
    }
    if (cls) {
      const c = long(String(cls));
      if (!/^https?:\/\//.test(c)) throw new DeviceRefused(`${cls} is no class (brick:, rec:, dhc: or s223:).`);
      classes.add(c);
    }
    if (!classes.size) classes.add(BRICK + "Equipment");
    return { concepts, classes };
  };
  const setFunctions = (d: string, fs: unknown, cls?: string) => {
    const { concepts, classes } = functions(fs, cls);
    put(d, P.fn, null);
    for (const c of concepts) add(d, P.fn, c);
    // the classes the functions bring replace those of the old ones; a point stays a point
    const keep = g.getObjects(d, TYPE, null).map((t) => t.value).filter((t) => t === POINT);
    put(d, TYPE, null);
    for (const t of new Set([...keep, ...classes])) add(d, TYPE, namedNode(t));
  };
  const article = (d: string, a: { seller: string; reference: string } | null | undefined) => {
    if (a === undefined) return;
    put(d, P.partner, a ? literal(text(a.seller, "A seller", LIMIT.label)) : null);
    put(d, P.reference, a ? literal(text(a.reference, "A reference", LIMIT.label)) : null);
  };
  /** One unit is one device: linking it here unlinks no other, it is refused. */
  const unit = (d: string, u: Unit | null | undefined) => {
    if (u === undefined) return;
    if (u === null) { put(d, P.assetTag, null); put(d, P.serial, null); return; }
    const id = text(u?.id, "A unit's id", LIMIT.unit);
    const other = g.getSubjects(P.assetTag, null, null).map((t) => t.value).find((x) => x !== d && str(g, x, P.assetTag) === id);
    if (other) throw new DeviceRefused(`That unit is already ${nameOf(g, other)}.`);
    put(d, P.assetTag, literal(id));
    put(d, P.serial, u.serial ? literal(text(u.serial, "A serial number", LIMIT.unit)) : null);
  };
  const optional = (d: string, p: string, v: unknown, what: string, max: number) => {
    if (v === undefined) return;
    put(d, p, v === null || v === "" ? null : literal(text(v, what, max)));
  };

  try {
    for (const [i, op] of ops.entries()) {
      const at = ops.length > 1 ? `Change ${i + 1} (${(op as { op?: string })?.op ?? "?"}): ` : "";
      try {
        switch (op?.op) {
          case "addRoomDevice": {
            const d = `${INSTANCE}${o.homeId}/device/${mint("device")}`;
            add(d, LABEL, literal(text(op.label, "A name", LIMIT.label)));
            setFunctions(d, op.functions, op.cls);
            if (op.room) locate(d, room(op.room));
            optional(d, P.notes, op.notes, "Notes", LIMIT.notes);
            optional(d, P.barcode, op.barcode, "A barcode", LIMIT.barcode);
            article(d, op.article);
            unit(d, op.unit);
            if (op.toVerify) put(d, P.toVerify, literal("true"));
            if (op.ref) refs[op.ref] = d;
            break;
          }
          case "setRoomDevice": {
            const d = device(op.device);
            if (op.label !== undefined) put(d, LABEL, literal(text(op.label, "A name", LIMIT.label)));
            if (op.functions !== undefined) setFunctions(d, op.functions);
            if (op.room !== undefined) locate(d, op.room ? room(op.room) : null);
            optional(d, P.notes, op.notes, "Notes", LIMIT.notes);
            optional(d, P.barcode, op.barcode, "A barcode", LIMIT.barcode);
            article(d, op.article);
            unit(d, op.unit);
            if (op.toVerify !== undefined) put(d, P.toVerify, op.toVerify ? literal("true") : null);
            break;
          }
          case "removeRoomDevice": {
            const d = device(op.device);
            g.removeQuads(g.getQuads(d, null, null, null));
            g.removeQuads(g.getQuads(null, null, d, null));
            break;
          }
          default: throw new DeviceRefused(`${(op as { op?: string })?.op ?? "?"} is not a change: addRoomDevice, setRoomDevice or removeRoomDevice.`);
        }
      } catch (e) {
        if (e instanceof DeviceRefused) throw new DeviceRefused(at + e.message);
        throw e;
      }
    }
  } catch (e) {
    if (e instanceof DeviceRefused) return { ttl, refs, problems: [e.message] };
    throw e;
  }
  const w = new Writer({ prefixes: PREFIXES });
  w.addQuads(g.getQuads(null, null, null, null));
  let out = "";
  w.end((err, result) => { if (err) throw err; out = result; });
  return { ttl: out, refs, problems: [] };
}
