/**
 * A home's network in its configuration graph (darkfactory ADR 0032): the LAN,
 * the addresses of its devices, how they reach each other, and the cabinet
 * (a rack or a wall shelf) the network devices sit in.
 *
 * On Brick, REC and 223P, with DHC terms only for what they lack
 * (skill dhc-tbox-reuse-first):
 *
 *   the LAN              rec:EquipmentCollection, rec:includes each device,
 *                        dhc:subnet, dhc:dhcpRangeStart, dhc:dhcpRangeEnd
 *   a device             rec:IPAddress, rec:MACAddress, dhc:hostname,
 *                        dhc:addressing ("reserved" | "device" | "dynamic")
 *   a link               <uplink> s223:connectedTo <device>, dhc:linkMedium on the device
 *   a cabinet            brick:ICT_Rack, rec:heightRUs (a rack) or dhc:shelves (a shelf),
 *                        rec:locatedIn its room
 *   a mounted device     rec:mountedOn the cabinet, dhc:mountPosition, rec:heightRUs
 *
 * The gateway and the DHCP server are the router the LAN includes: no fact of
 * their own. The devices themselves are device-shared's (their functions and
 * room); this module only adds and reads their network facts.
 *
 *   readNetwork(ttl)                      the LAN, its devices and cabinets
 *   applyNetwork(ttl, ops, o)             edits as ops → the new Turtle, or the problems
 *   networkFindings(net, o)               what is wrong or risky, for the page and claude.ai
 *   suggestAddresses(net, o)              setAddress ops giving each device a fixed address
 *
 * Pure (n3 only).
 */
import { RULES } from "../spatial-shared/rules.generated";
import { FUNCTIONS_IRI } from "../capture-shared/functions.generated";
import { readDevices, type Device } from "../device-shared/device";
import { DataFactory, Parser, Store, Writer, type Quad } from "n3";

const { namedNode, literal, quad } = DataFactory;
const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const RDFS = "http://www.w3.org/2000/01/rdf-schema#";
const XSD = "http://www.w3.org/2001/XMLSchema#";
const DHC = "https://digitalhome.cloud/ontology#";
const DHP = "https://digitalhome.cloud/pro#";
const REC = "https://w3id.org/rec#";
const BRICK = "https://brickschema.org/schema/Brick#";
const S223 = "http://data.ashrae.org/standard223#";
const TYPE = RDF + "type", LABEL = RDFS + "label";
const INSTANCE = "https://digitalhome.cloud/instance/";
const PREFIXES = { rdf: RDF, rdfs: RDFS, xsd: XSD, dhc: DHC, dhp: DHP, rec: REC, brick: BRICK, s223: S223, dhf: FUNCTIONS_IRI };

const C = { lan: REC + "EquipmentCollection", rack: BRICK + "ICT_Rack" };
const P = {
  includes: REC + "includes", subnet: DHC + "subnet", dhcpStart: DHC + "dhcpRangeStart", dhcpEnd: DHC + "dhcpRangeEnd",
  ip: REC + "IPAddress", mac: REC + "MACAddress", hostname: DHC + "hostname", addressing: DHC + "addressing",
  connectedTo: S223 + "connectedTo", medium: DHC + "linkMedium",
  units: REC + "heightRUs", shelves: DHC + "shelves", mountedOn: REC + "mountedOn", position: DHC + "mountPosition",
  located: REC + "locatedIn", locationOf: REC + "isLocationOf", fn: DHP + "function",
};
const POINT = DHP + "Point";

export const ADDRESSING = ["reserved", "device", "dynamic"] as const;
export type Addressing = (typeof ADDRESSING)[number];
export const MEDIA = ["ethernet", "wifi-2.4", "wifi-5", "wifi-6", "powerline"] as const;
export type Medium = (typeof MEDIA)[number];
const LIMIT = { ops: 300, label: 80, hostname: 63, units: 48, shelves: 12, cabinets: 10 };

/** What a device is to the network: infrastructure keeps the network up and wants a fixed address. */
export type Role = "infrastructure" | "device";
const INFRA_TYPES = ["Network_Router", "Ethernet_Switch", "Wireless_Access_Point", "Gateway", "Server", "Data_Network_Equipment"].map((c) => BRICK + c);
const INFRA_FUNCTIONS = ["network/controlled/router", "network/controlled/switch", "network/controlled/access-point", "network/controlled/gateway", "network/passive/panel"];

export interface NetDevice {
  iri: string; id: string; label: string; types: string[]; functions: string[]; room?: { iri: string; label: string };
  role: Role; inLan: boolean;
  ip?: string; mac?: string; hostname?: string; addressing?: Addressing;
  uplink?: { iri: string; label: string; medium?: Medium };
  mount?: { cabinet: string; position: number; height: number };
  toVerify?: boolean;
}
export interface Cabinet {
  iri: string; id: string; label: string; form: "rack" | "shelf";
  /** Height units of a rack, or shelves of a shelf. */
  size: number; room?: { iri: string; label: string };
  /** The devices on it, by position. */
  devices: { iri: string; label: string; position: number; height: number }[];
}
export interface Network {
  /** The LAN node, once there is one. */
  iri?: string; label?: string; subnet?: string; dhcpStart?: string; dhcpEnd?: string;
  /** The router's address, the network's gateway and DHCP server. */
  gateway?: { iri: string; label: string; ip?: string };
  /** Every device with a network fact, a network function, or in the LAN; infrastructure first. */
  devices: NetDevice[];
  cabinets: Cabinet[];
}

// ---------------------------------------------------------------- addresses --

/** An IPv4 address as a number, or null. */
export function ipNumber(s: unknown): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(s ?? "").trim());
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}
export const ipText = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
/** A subnet as its first address and size; only private IPv4 /16 to /30. */
export function subnetOf(s: unknown): { base: number; bits: number; size: number } | null {
  const m = /^([\d.]+)\/(\d{1,2})$/.exec(String(s ?? "").trim());
  if (!m) return null;
  const ip = ipNumber(m[1]), bits = Number(m[2]);
  if (ip === null || bits < 16 || bits > 30) return null;
  const size = 2 ** (32 - bits);
  return { base: ip - (ip % size), bits, size };
}
const inSubnet = (ip: number, net: { base: number; size: number }) => ip > net.base && ip < net.base + net.size - 1;
export function macText(s: unknown): string | null {
  const hex = String(s ?? "").trim().toLowerCase().replace(/[^0-9a-f]/g, "");
  if (hex.length !== 12 || !/^[0-9a-f:\-. ]+$/i.test(String(s).trim())) return null;
  return hex.match(/../g)!.join(":");
}

// --------------------------------------------------------------------- read --

const parse = (ttl: string) => new Store(new Parser().parse(ttl ?? ""));
const tail = (iri: string) => iri.slice(Math.max(iri.lastIndexOf("/"), iri.lastIndexOf("#")) + 1);
const str = (g: Store, s: string, p: string) => g.getObjects(s, p, null)[0]?.value;
const num = (g: Store, s: string, p: string) => { const v = Number(str(g, s, p)); return Number.isFinite(v) && str(g, s, p) !== undefined ? v : undefined; };
const nameOf = (g: Store, iri: string) => str(g, iri, LABEL) || tail(iri);
const is = (g: Store, iri: string, cls: string) => g.countQuads(iri, TYPE, cls, null) > 0;
const lanOf = (g: Store) => g.getSubjects(TYPE, C.lan, null).map((t) => t.value).find((x) => g.countQuads(x, P.subnet, null, null) > 0 || g.countQuads(x, P.includes, null, null) > 0);
const roleOf = (d: Pick<Device, "types" | "functions">): Role => {
  const long = d.types.map((t) => t.replace(/^brick:/, BRICK));
  return long.some((t) => INFRA_TYPES.includes(t)) || d.functions.some((f) => INFRA_FUNCTIONS.includes(f)) ? "infrastructure" : "device";
};

export function readNetwork(ttl: string): Network {
  const g = parse(ttl);
  const lan = lanOf(g);
  const inLan = new Set(lan ? g.getObjects(lan, P.includes, null).map((t) => t.value) : []);
  const cabinets: Cabinet[] = g.getSubjects(TYPE, C.rack, null).map((t) => t.value).map((iri) => {
    const shelves = num(g, iri, P.shelves);
    const room = str(g, iri, P.located);
    return {
      iri, id: tail(iri), label: nameOf(g, iri), form: shelves !== undefined ? "shelf" : "rack",
      size: shelves ?? num(g, iri, P.units) ?? 0, ...(room ? { room: { iri: room, label: nameOf(g, room) } } : {}),
      devices: g.getSubjects(P.mountedOn, iri, null).map((t) => t.value)
        .map((d) => ({ iri: d, label: nameOf(g, d), position: num(g, d, P.position) ?? 0, height: num(g, d, P.units) ?? 1 }))
        .sort((a, b) => a.position - b.position),
    } as Cabinet;
  }).sort((a, b) => a.label.localeCompare(b.label));
  const rackIris = new Set(cabinets.map((c) => c.iri));

  const devices: NetDevice[] = [];
  for (const d of readDevices(ttl)) {
    if (rackIris.has(d.iri)) continue;
    const ip = str(g, d.iri, P.ip), mac = str(g, d.iri, P.mac), hostname = str(g, d.iri, P.hostname);
    const addressing = str(g, d.iri, P.addressing) as Addressing | undefined;
    const up = g.getSubjects(P.connectedTo, d.iri, null)[0]?.value;
    const on = str(g, d.iri, P.mountedOn);
    const networked = d.functions.some((f) => f.startsWith("network/")) || inLan.has(d.iri);
    if (!networked && !ip && !mac && !hostname && !addressing && !up && !on && g.countQuads(d.iri, P.connectedTo, null, null) === 0) continue;
    const n: NetDevice = {
      iri: d.iri, id: d.id, label: d.label, types: d.types, functions: d.functions, role: roleOf(d), inLan: inLan.has(d.iri),
      ...(d.room ? { room: d.room } : {}), ...(d.toVerify ? { toVerify: true } : {}),
    };
    if (ip) n.ip = ip; if (mac) n.mac = mac; if (hostname) n.hostname = hostname;
    if (addressing && (ADDRESSING as readonly string[]).includes(addressing)) n.addressing = addressing;
    if (up) { const m = str(g, d.iri, P.medium) as Medium | undefined; n.uplink = { iri: up, label: nameOf(g, up), ...(m ? { medium: m } : {}) }; }
    if (on) n.mount = { cabinet: on, position: num(g, d.iri, P.position) ?? 0, height: num(g, d.iri, P.units) ?? 1 };
    devices.push(n);
  }
  devices.sort((a, b) => (a.role === b.role ? 0 : a.role === "infrastructure" ? -1 : 1)
    || (ipNumber(a.ip) ?? 2 ** 32) - (ipNumber(b.ip) ?? 2 ** 32) || a.label.localeCompare(b.label));

  const net: Network = { devices, cabinets };
  if (lan) {
    net.iri = lan; net.label = nameOf(g, lan);
    const s = str(g, lan, P.subnet), a = str(g, lan, P.dhcpStart), b = str(g, lan, P.dhcpEnd);
    if (s) net.subnet = s; if (a) net.dhcpStart = a; if (b) net.dhcpEnd = b;
  }
  const router = devices.find((d) => d.types.includes("brick:Network_Router") || d.functions.includes("network/controlled/router"));
  if (router) net.gateway = { iri: router.iri, label: router.label, ...(router.ip ? { ip: router.ip } : {}) };
  return net;
}

// -------------------------------------------------------------------- write --

export type NetworkOp =
  | { op: "setNetwork"; label?: string; subnet?: string | null; dhcpStart?: string | null; dhcpEnd?: string | null }
  | { op: "setAddress"; device: string; ip?: string | null; mac?: string | null; hostname?: string | null; addressing?: Addressing | null }
  | { op: "leaveNetwork"; device: string }
  | { op: "connect"; device: string; to: string; medium?: Medium | null }
  | { op: "disconnect"; device: string }
  | { op: "addCabinet"; label: string; form: "rack" | "shelf"; size: number; room?: string; ref?: string }
  | { op: "setCabinet"; cabinet: string; label?: string; size?: number; room?: string | null }
  | { op: "removeCabinet"; cabinet: string }
  | { op: "mount"; device: string; cabinet: string; position: number; height?: number }
  | { op: "unmount"; device: string };

export const NETWORK_OPS = ["setNetwork", "setAddress", "leaveNetwork", "connect", "disconnect", "addCabinet", "setCabinet", "removeCabinet", "mount", "unmount"];
export const isNetworkOp = (op: unknown): op is NetworkOp => NETWORK_OPS.includes(String((op as { op?: string })?.op));
export interface NetworkOptions { homeId: string; refs?: Record<string, string> }
export class NetworkRefused extends Error {}

const mint = (kind: string) => {
  const a = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < 8; i++) s += a[Math.floor(Math.random() * a.length)];
  return `${kind}-${s}`;
};

/** All or nothing, as the devices and the boards: the first op refused stops it. */
export function applyNetwork(ttl: string, ops: NetworkOp[], o: NetworkOptions): { ttl: string; refs: Record<string, string>; problems: string[] } {
  const g = parse(ttl);
  const refs: Record<string, string> = { ...(o.refs ?? {}) };
  if (!Array.isArray(ops) || !ops.length) return { ttl, refs, problems: ["Nothing to change."] };
  if (ops.length > LIMIT.ops) return { ttl, refs, problems: [`At most ${LIMIT.ops} changes at a time.`] };
  if (!/^h-[a-z0-9]{4,40}$/.test(o.homeId)) return { ttl, refs, problems: ["A home id is needed to name new things."] };

  const iriOf = (raw: unknown) => {
    const s = String(raw ?? "").trim();
    if (s.startsWith("$")) return refs[s.slice(1)] ?? "";
    if (/^https?:\/\//.test(s)) return s;
    return g.getSubjects(TYPE, null, null).map((t) => t.value).find((x) => tail(x) === s) ?? "";
  };
  const device = (raw: unknown) => {
    const iri = iriOf(raw);
    if (!iri || is(g, iri, C.rack) || !(g.countQuads(iri, P.fn, null, null) > 0 || is(g, iri, POINT))) throw new NetworkRefused(`No such device: ${raw}.`);
    return iri;
  };
  const cabinet = (raw: unknown) => {
    const iri = iriOf(raw);
    if (!iri || !is(g, iri, C.rack)) throw new NetworkRefused(`No such cabinet: ${raw}.`);
    return iri;
  };
  const room = (raw: unknown) => {
    const iri = iriOf(raw);
    if (!iri || !g.getObjects(iri, TYPE, null).some((t) => RULES.classes[t.value] || /Room$|Space$|Zone$|Level$/.test(t.value))) throw new NetworkRefused(`No such room: ${raw}.`);
    return iri;
  };
  const text = (s: unknown, what: string, max: number) => {
    const t = String(s ?? "").trim();
    if (!t || t.length > max) throw new NetworkRefused(`${what} is 1 to ${max} characters.`);
    return t;
  };
  const whole = (v: unknown, what: string, min: number, max: number) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new NetworkRefused(`${what} is a whole number from ${min} to ${max}.`);
    return n;
  };
  const put = (s: string, p: string, v: Quad["object"] | null) => {
    g.removeQuads(g.getQuads(s, p, null, null));
    if (v) g.addQuad(quad(namedNode(s), namedNode(p), v));
  };
  const int = (n: number) => literal(String(n), namedNode(XSD + "integer"));
  const locate = (d: string, r: string | null) => {
    for (const old of g.getObjects(d, P.located, null)) g.removeQuads(g.getQuads(old, P.locationOf, d, null));
    put(d, P.located, r ? namedNode(r) : null);
    if (r) g.addQuad(quad(namedNode(r), namedNode(P.locationOf), namedNode(d)));
  };
  const lan = () => {
    let l = lanOf(g);
    if (!l) {
      l = `${INSTANCE}${o.homeId}/network/${mint("network")}`;
      g.addQuad(quad(namedNode(l), namedNode(TYPE), namedNode(C.lan)));
      g.addQuad(quad(namedNode(l), namedNode(LABEL), literal("Home network")));
    }
    return l;
  };
  const ipLiteral = (v: unknown, what: string) => {
    if (ipNumber(v) === null) throw new NetworkRefused(`${what} ${v} is no IPv4 address (like 192.168.1.20).`);
    return literal(ipText(ipNumber(v)!));
  };
  /** The devices mounted on a cabinet, as [from, to] units, without the one moving. */
  const taken = (cab: string, except: string) => g.getSubjects(P.mountedOn, cab, null).map((t) => t.value).filter((x) => x !== except)
    .map((x) => { const p = num(g, x, P.position) ?? 0, h = num(g, x, P.units) ?? 1; return { x, from: p, to: p + h - 1 }; });

  try {
    for (const [i, op] of ops.entries()) {
      const at = ops.length > 1 ? `Change ${i + 1} (${(op as { op?: string })?.op ?? "?"}): ` : "";
      try {
        switch (op?.op) {
          case "setNetwork": {
            const l = lan();
            if (op.label !== undefined) put(l, LABEL, literal(text(op.label, "A name", LIMIT.label)));
            if (op.subnet !== undefined) {
              if (op.subnet !== null && !subnetOf(op.subnet)) throw new NetworkRefused(`${op.subnet} is no subnet; write it like 192.168.1.0/24 (/16 to /30).`);
              const s = op.subnet === null ? null : subnetOf(op.subnet)!;
              put(l, P.subnet, s ? literal(`${ipText(s.base)}/${s.bits}`) : null);
            }
            if (op.dhcpStart !== undefined) put(l, P.dhcpStart, op.dhcpStart === null ? null : ipLiteral(op.dhcpStart, "The DHCP range's start"));
            if (op.dhcpEnd !== undefined) put(l, P.dhcpEnd, op.dhcpEnd === null ? null : ipLiteral(op.dhcpEnd, "The DHCP range's end"));
            const a = ipNumber(str(g, l, P.dhcpStart)), b = ipNumber(str(g, l, P.dhcpEnd));
            if (a !== null && b !== null && a > b) throw new NetworkRefused("The DHCP range starts after it ends.");
            break;
          }
          case "setAddress": {
            const d = device(op.device);
            g.addQuad(quad(namedNode(lan()), namedNode(P.includes), namedNode(d)));
            if (op.ip !== undefined) put(d, P.ip, op.ip === null || op.ip === "" ? null : ipLiteral(op.ip, "The address"));
            if (op.mac !== undefined) {
              const m = op.mac === null || op.mac === "" ? null : macText(op.mac);
              if (op.mac && !m) throw new NetworkRefused(`${op.mac} is no MAC address (like ec:b5:fa:94:94:4c).`);
              put(d, P.mac, m ? literal(m) : null);
            }
            if (op.hostname !== undefined) {
              const h = op.hostname === null || op.hostname === "" ? null : text(op.hostname, "A hostname", LIMIT.hostname);
              if (h && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(h)) throw new NetworkRefused(`${h} is no hostname: letters, digits, "-", "_" and ".".`);
              put(d, P.hostname, h ? literal(h) : null);
            }
            if (op.addressing !== undefined) {
              if (op.addressing !== null && !ADDRESSING.includes(op.addressing)) throw new NetworkRefused(`Addressing is ${ADDRESSING.join(", ")}.`);
              put(d, P.addressing, op.addressing ? literal(op.addressing) : null);
            }
            break;
          }
          case "leaveNetwork": {
            const d = device(op.device);
            for (const p of [P.ip, P.mac, P.hostname, P.addressing, P.medium]) put(d, p, null);
            g.removeQuads(g.getQuads(null, P.includes, d, null));
            g.removeQuads(g.getQuads(null, P.connectedTo, d, null));
            g.removeQuads(g.getQuads(d, P.connectedTo, null, null));
            break;
          }
          case "connect": {
            const d = device(op.device), up = device(op.to);
            if (d === up) throw new NetworkRefused("A device can't be its own uplink.");
            // no loops: walking up from the uplink must not reach the device
            for (let x: string | undefined = up, n = 0; x && n < 64; x = g.getSubjects(P.connectedTo, x, null)[0]?.value, n++) {
              if (x === d) throw new NetworkRefused(`${nameOf(g, up)} already reaches the network through ${nameOf(g, d)}.`);
            }
            g.removeQuads(g.getQuads(null, P.connectedTo, d, null));
            g.addQuad(quad(namedNode(up), namedNode(P.connectedTo), namedNode(d)));
            if (op.medium !== undefined) {
              if (op.medium !== null && !MEDIA.includes(op.medium)) throw new NetworkRefused(`A link is ${MEDIA.join(", ")}.`);
              put(d, P.medium, op.medium ? literal(op.medium) : null);
            }
            const l = lan();
            g.addQuad(quad(namedNode(l), namedNode(P.includes), namedNode(d)));
            g.addQuad(quad(namedNode(l), namedNode(P.includes), namedNode(up)));
            break;
          }
          case "disconnect": {
            const d = device(op.device);
            g.removeQuads(g.getQuads(null, P.connectedTo, d, null));
            put(d, P.medium, null);
            break;
          }
          case "addCabinet": {
            if (g.getSubjects(TYPE, C.rack, null).length >= LIMIT.cabinets) throw new NetworkRefused(`At most ${LIMIT.cabinets} cabinets in a home.`);
            if (op.form !== "rack" && op.form !== "shelf") throw new NetworkRefused("A cabinet is a rack or a shelf.");
            const c = `${INSTANCE}${o.homeId}/cabinet/${mint("cabinet")}`;
            g.addQuad(quad(namedNode(c), namedNode(TYPE), namedNode(C.rack)));
            put(c, LABEL, literal(text(op.label, "A name", LIMIT.label)));
            if (op.form === "rack") put(c, P.units, int(whole(op.size, "A rack's height in units", 1, LIMIT.units)));
            else put(c, P.shelves, int(whole(op.size, "A shelf's number of shelves", 1, LIMIT.shelves)));
            if (op.room) locate(c, room(op.room));
            if (op.ref) refs[op.ref] = c;
            break;
          }
          case "setCabinet": {
            const c = cabinet(op.cabinet);
            if (op.label !== undefined) put(c, LABEL, literal(text(op.label, "A name", LIMIT.label)));
            if (op.size !== undefined) {
              const shelf = g.countQuads(c, P.shelves, null, null) > 0;
              const n = shelf ? whole(op.size, "A shelf's number of shelves", 1, LIMIT.shelves) : whole(op.size, "A rack's height in units", 1, LIMIT.units);
              const over = taken(c, "").find((t) => t.to > n);
              if (over) throw new NetworkRefused(`${nameOf(g, over.x)} sits at ${over.from}; take it off first.`);
              put(c, shelf ? P.shelves : P.units, int(n));
            }
            if (op.room !== undefined) {
              const r = op.room ? room(op.room) : null;
              locate(c, r);
              for (const d of g.getSubjects(P.mountedOn, c, null)) locate(d.value, r);
            }
            break;
          }
          case "removeCabinet": {
            const c = cabinet(op.cabinet);
            for (const d of g.getSubjects(P.mountedOn, c, null)) { put(d.value, P.mountedOn, null); put(d.value, P.position, null); put(d.value, P.units, null); }
            g.removeQuads(g.getQuads(c, null, null, null));
            g.removeQuads(g.getQuads(null, null, c, null));
            break;
          }
          case "mount": {
            const d = device(op.device), c = cabinet(op.cabinet);
            const shelf = g.countQuads(c, P.shelves, null, null) > 0;
            const size = num(g, c, shelf ? P.shelves : P.units) ?? 0;
            const pos = whole(op.position, shelf ? "A shelf" : "A height unit", 1, size);
            const h = shelf ? 1 : whole(op.height ?? 1, "A device's height in units", 1, size);
            if (!shelf) {
              if (pos + h - 1 > size) throw new NetworkRefused(`The rack has ${size} units; ${h} from ${pos} don't fit.`);
              const clash = taken(c, d).find((t) => pos <= t.to && pos + h - 1 >= t.from);
              if (clash) throw new NetworkRefused(`${nameOf(g, clash.x)} already takes unit ${Math.max(pos, clash.from)}.`);
            }
            put(d, P.mountedOn, namedNode(c));
            put(d, P.position, int(pos));
            put(d, P.units, shelf ? null : int(h));
            const r = str(g, c, P.located);
            if (r) locate(d, r);
            break;
          }
          case "unmount": {
            const d = device(op.device);
            put(d, P.mountedOn, null); put(d, P.position, null); put(d, P.units, null);
            break;
          }
          default: throw new NetworkRefused(`${(op as { op?: string })?.op ?? "?"} is not a change: ${NETWORK_OPS.join(", ")}.`);
        }
      } catch (e) {
        if (e instanceof NetworkRefused) throw new NetworkRefused(at + e.message);
        throw e;
      }
    }
  } catch (e) {
    if (e instanceof NetworkRefused) return { ttl, refs, problems: [e.message] };
    throw e;
  }
  const w = new Writer({ prefixes: PREFIXES });
  w.addQuads(g.getQuads(null, null, null, null));
  let out = "";
  w.end((err, result) => { if (err) throw err; out = result; });
  return { ttl: out, refs, problems: [] };
}

// ----------------------------------------------------------------- findings --

export interface NetworkFinding {
  level: "error" | "warning" | "info";
  code: "subnet" | "dhcpRange" | "outside" | "inRange" | "duplicateIp" | "duplicateMac" | "noMac" | "tooMany" | "notFixed" | "noAddress" | "edge";
  message: string; devices?: string[];
}
export interface FindingOptions {
  /** How many reservations the DHCP server keeps (the router article's; an Orange Belgium modem: 32). */
  reservationLimit?: number;
}

/** What is wrong (error), risky (warning) or missing (info) in a home's network. */
export function networkFindings(net: Network, o: FindingOptions = {}): NetworkFinding[] {
  const out: NetworkFinding[] = [];
  const sub = net.subnet ? subnetOf(net.subnet) : null;
  if (!net.subnet) out.push({ level: "info", code: "subnet", message: "The network's subnet isn't set (like 192.168.1.0/24)." });
  else if (!sub) out.push({ level: "error", code: "subnet", message: `${net.subnet} is no subnet.` });
  const a = ipNumber(net.dhcpStart), b = ipNumber(net.dhcpEnd);
  if (a === null || b === null) out.push({ level: "info", code: "dhcpRange", message: "The DHCP range isn't set: fixed addresses can't be checked against it. It is on the router's DHCP page." });
  else if (sub && (!inSubnet(a, sub) || !inSubnet(b, sub))) out.push({ level: "error", code: "dhcpRange", message: `The DHCP range ${net.dhcpStart}–${net.dhcpEnd} isn't inside ${net.subnet}.` });

  const byIp = new Map<number, NetDevice[]>(), byMac = new Map<string, NetDevice[]>();
  let reserved = 0;
  for (const d of net.devices) {
    const ip = ipNumber(d.ip);
    const fixed = d.addressing === "reserved" || d.addressing === "device";
    if (ip !== null) {
      byIp.set(ip, [...(byIp.get(ip) ?? []), d]);
      if (sub && !inSubnet(ip, sub)) out.push({ level: "error", code: "outside", message: `${d.label}: ${d.ip} isn't in ${net.subnet}.`, devices: [d.iri] });
      // a reservation inside the range is what routers expect; an address set on the device is not
      else if (d.addressing === "device" && a !== null && b !== null && ip >= a && ip <= b) {
        out.push({ level: "warning", code: "inRange", message: `${d.label} sets its own address ${d.ip}, inside the DHCP range ${net.dhcpStart}–${net.dhcpEnd}, so the router may hand it to another device too. Reserve it on the router (it needs the MAC), or move it outside the range.`, devices: [d.iri] });
      }
    }
    if (d.mac) byMac.set(d.mac, [...(byMac.get(d.mac) ?? []), d]);
    if (d.addressing === "reserved") {
      reserved++;
      if (!d.mac) out.push({ level: "warning", code: "noMac", message: `${d.label}: a reservation needs the device's MAC address.`, devices: [d.iri] });
      if (ip === null) out.push({ level: "warning", code: "noAddress", message: `${d.label} is to be reserved but has no address yet.`, devices: [d.iri] });
    }
    if (d.addressing === "device" && ip === null) out.push({ level: "warning", code: "noAddress", message: `${d.label} sets its own address, but which one isn't recorded.`, devices: [d.iri] });
    if (d.role === "infrastructure" && !fixed) {
      out.push({ level: "warning", code: "notFixed", message: `${d.label} keeps the network running and should have a fixed address (a reservation, or set on the device).`, devices: [d.iri] });
    }
  }
  for (const [ip, ds] of byIp) if (ds.length > 1) out.push({ level: "error", code: "duplicateIp", message: `${ipText(ip)} is given to ${ds.map((d) => d.label).join(" and ")}.`, devices: ds.map((d) => d.iri) });
  for (const [mac, ds] of byMac) if (ds.length > 1) out.push({ level: "error", code: "duplicateMac", message: `${mac} is the MAC address of ${ds.map((d) => d.label).join(" and ")}: one of them is wrong.`, devices: ds.map((d) => d.iri) });
  const limit = o.reservationLimit ?? 32;
  if (reserved > limit) out.push({ level: "error", code: "tooMany", message: `${reserved} reservations, but the router keeps at most ${limit}. Set some devices' addresses on the device, or leave them dynamic.` });
  if (!net.devices.some((d) => d.types.includes("brick:Server"))) out.push({ level: "info", code: "edge", message: "No edge server is planned: the home's DHC edge needs a fixed address and a place." });
  const rank = { error: 0, warning: 1, info: 2 };
  return out.sort((x, y) => rank[x.level] - rank[y.level]);
}

// -------------------------------------------------------------- suggestions --

export interface SuggestOptions {
  /** Host numbers (the last part of a /24) for infrastructure and for the other devices. */
  infrastructure?: [number, number]; devices?: [number, number];
}

/**
 * setAddress ops that give every device on the network a fixed address: a
 * valid fixed address it already has is kept. Set on the device, it stays so
 * outside the DHCP range; inside it, it becomes a reservation of the same
 * address, so the router hands it to no one else (a router whose range takes
 * the whole subnet, as Orange Belgium's). Infrastructure gets the next free
 * address in .2–.9, the other devices with an address, a MAC or a network
 * function in .50–.79, as reservations, which may lie inside the range. A
 * device that holds a free address already keeps it, reserved: nothing
 * changes for it.
 * Personal devices are not in the configuration, so they stay dynamic.
 */
export function suggestAddresses(net: Network, o: SuggestOptions = {}): { ops: NetworkOp[]; left: string[] } {
  const sub = net.subnet ? subnetOf(net.subnet) : null;
  if (!sub) return { ops: [], left: ["Set the network's subnet first."] };
  const a = ipNumber(net.dhcpStart), b = ipNumber(net.dhcpEnd);
  const inDhcp = (ip: number) => a !== null && b !== null && ip >= a && ip <= b;
  const ranges = { infrastructure: o.infrastructure ?? [2, 9], device: o.devices ?? [50, 79] } as Record<Role, [number, number]>;
  const used = new Set<number>();
  const count = new Map<number, number>();
  for (const d of net.devices) { const ip = ipNumber(d.ip); if (ip !== null) count.set(ip, (count.get(ip) ?? 0) + 1); }
  const keeps = (d: NetDevice) => {
    const ip = ipNumber(d.ip);
    return ip !== null && inSubnet(ip, sub) && count.get(ip) === 1 && (d.addressing === "reserved" || (d.addressing === "device" && !inDhcp(ip)));
  };
  for (const d of net.devices) if (keeps(d)) used.add(ipNumber(d.ip)!);
  const next = (role: Role) => {
    const [from, to] = ranges[role];
    for (let h = from; h <= to; h++) {
      const ip = sub.base + h;
      if (inSubnet(ip, sub) && !used.has(ip)) { used.add(ip); return ip; }
    }
    return null;
  };
  const ops: NetworkOp[] = [], left: string[] = [];
  const wanted = net.devices.filter((d) => !keeps(d) && (d.role === "infrastructure" || d.ip || d.mac || d.functions.some((f) => f.startsWith("network/"))));
  for (const d of [...wanted.filter((x) => x.role === "infrastructure"), ...wanted.filter((x) => x.role !== "infrastructure")]) {
    // a device that already holds a free, valid address outside the range keeps it
    const cur = ipNumber(d.ip);
    let ip: number | null = cur !== null && inSubnet(cur, sub) && !used.has(cur) && count.get(cur) === 1 ? cur : null;
    if (ip !== null) used.add(ip); else ip = next(d.role);
    if (ip === null) { left.push(`${d.label}: no free address left in .${ranges[d.role][0]}–.${ranges[d.role][1]}.`); continue; }
    ops.push({ op: "setAddress", device: d.iri, ip: ipText(ip), addressing: d.addressing === "device" && !inDhcp(ip) ? "device" : "reserved" });
  }
  return { ops, left };
}

/** The reservations to enter on the router: description, MAC, address, sorted by address. */
export function reservations(net: Network): { label: string; hostname?: string; mac?: string; ip?: string }[] {
  return net.devices.filter((d) => d.addressing === "reserved")
    .map((d) => ({ label: d.label, ...(d.hostname ? { hostname: d.hostname } : {}), ...(d.mac ? { mac: d.mac } : {}), ...(d.ip ? { ip: d.ip } : {}) }))
    .sort((x, y) => (ipNumber(x.ip) ?? 2 ** 32) - (ipNumber(y.ip) ?? 2 ** 32));
}
