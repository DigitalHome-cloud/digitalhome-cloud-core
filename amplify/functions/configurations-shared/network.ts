// A home's network (darkfactory ADR 0032), the same for the Portal and for
// claude.ai: the LAN of a version or option with its findings and the edge's
// latest scan beside it, and edits as ops into a planning option. The caller
// has already been allowed for the home.
//
// The scan is the devops edge's (POST /edge/v1/network/scan): what answered on
// the LAN, personal phones included. Only the latest is kept, at
// configurations/scans/<homeId>/lan.json; nothing of it goes into the
// configuration unless a person adds a device.

import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { store } from "./store";
import { graphOf } from "./api";
import { BadRequest, splitOptionId, versionId } from "./rules";
import { DEVICE_OPS, applyDevices, isDeviceOp, type DeviceOp } from "../device-shared/device";
import {
  ADDRESSING, MEDIA, NETWORK_OPS, applyNetwork, isNetworkOp, macText, ipNumber, networkFindings, readNetwork, reservations, suggestAddresses,
  type Network, type NetworkOp,
} from "../network-shared/network";

type Args = Record<string, unknown>;
const BUCKET = () => process.env.STORAGE_BUCKET_NAME!;
let s3: S3Client | null = null;
const client = () => (s3 ??= new S3Client({}));
const scanKey = (home: string) => `configurations/scans/${home}/lan.json`;

/** What the network page and claude.ai may do, for the pickers. */
export const NETWORK_TYPES = { ops: [...NETWORK_OPS, ...DEVICE_OPS], addressing: ADDRESSING, media: MEDIA, reservationLimit: 32 };

/* ------------------------------------------------------------------ scans -- */

export interface ScanDevice { ip: string; mac?: string; vendor?: string; hostname?: string; ports?: number[]; role?: string }
export interface Scan { at: string; by: string; devices: ScanDevice[] }
const LIMIT = { devices: 512, text: 120, ports: 64 };
const clip = (v: unknown) => { const s = String(v ?? "").trim(); return s ? s.slice(0, LIMIT.text) : undefined; };

/** A scan as the edge sends it, checked and trimmed: addresses that are addresses, at most 512 devices. */
export function cleanScan(body: Args, by: string): Scan {
  const list = body.devices;
  if (!Array.isArray(list)) throw new BadRequest("devices is a list of { ip, mac?, vendor?, hostname?, ports?, role? }");
  if (list.length > LIMIT.devices) throw new BadRequest(`At most ${LIMIT.devices} devices in a scan.`);
  const devices: ScanDevice[] = [];
  for (const d of list as Args[]) {
    if (ipNumber(d?.ip) === null) continue;
    const s: ScanDevice = { ip: String(d.ip).trim() };
    const mac = macText(d.mac); if (mac) s.mac = mac;
    for (const k of ["vendor", "hostname", "role"] as const) { const v = clip(d[k]); if (v) s[k] = v; }
    if (Array.isArray(d.ports)) s.ports = (d.ports as unknown[]).map(Number).filter((p) => Number.isInteger(p) && p > 0 && p < 65536).slice(0, LIMIT.ports);
    devices.push(s);
  }
  const at = typeof body.at === "string" && !Number.isNaN(Date.parse(body.at)) ? new Date(body.at).toISOString() : new Date().toISOString();
  return { at, by, devices };
}

export async function saveScan(home: string, body: Args, by: string) {
  const scan = cleanScan(body, by);
  await client().send(new PutObjectCommand({ Bucket: BUCKET(), Key: scanKey(home), Body: JSON.stringify(scan), ContentType: "application/json" }));
  return { status: "ok", at: scan.at, devices: scan.devices.length };
}

export async function readScan(home: string): Promise<Scan | null> {
  try {
    const o = await client().send(new GetObjectCommand({ Bucket: BUCKET(), Key: scanKey(home) }));
    return JSON.parse(await o.Body!.transformToString()) as Scan;
  } catch (e) {
    if ((e as { name?: string }).name === "NoSuchKey") return null;
    throw e;
  }
}

/** Each configured device beside what the scan saw, and what the scan saw that the configuration lacks. */
export function compare(net: Network, scan: Scan | null) {
  if (!scan) return null;
  const byMac = new Map(scan.devices.filter((d) => d.mac).map((d) => [d.mac!, d]));
  const byIp = new Map(scan.devices.map((d) => [d.ip, d]));
  const seen = new Set<ScanDevice>();
  const devices = net.devices.map((d) => {
    const s = (d.mac && byMac.get(d.mac)) || (!d.mac && d.ip ? byIp.get(d.ip) : undefined);
    if (s) seen.add(s);
    const status = !s ? "notSeen" : d.ip && s.ip !== d.ip ? "otherIp" : !d.mac && s.mac ? "newMac" : "ok";
    return { iri: d.iri, status, ...(s ? { seen: s } : {}) };
  });
  return { at: scan.at, devices, unknown: scan.devices.filter((d) => !seen.has(d)) };
}

/* ------------------------------------------------------------------- read -- */

const view = (ttl: string, reservationLimit?: number) => {
  const net = readNetwork(ttl);
  return { network: net, findings: networkFindings(net, { reservationLimit }), reservations: reservations(net), suggestion: suggestAddresses(net) };
};
const limitOf = (a: Args) => { const n = Number(a.reservationLimit); return Number.isInteger(n) && n > 0 && n <= 1024 ? n : undefined; };

/** The network of a version or option (the live configuration when none is named), with the latest scan beside it. */
export async function network(home: string, a: Args) {
  const g = await graphOf(home, a.id);
  const v = view(g.ttl, limitOf(a));
  const scan = a.scan === false ? null : await readScan(home);
  return { id: g.id, kind: g.kind, version: g.version, ...v, scan: compare(v.network, scan), ...(a.types ? { types: NETWORK_TYPES } : {}) };
}

/* ---------------------------------------------------------------- changes -- */

/**
 * Edits to a home's network as ops, into a planning option (a new one from the
 * live configuration when none is named), all or none. Network ops
 * (network-shared) and device ops (device-shared) mix and share $refs, so one
 * call can add a device, give it an address and mount it. { op:
 * "suggestAddresses" } applies the suggested fixed addresses at that point.
 */
export async function changeNetwork(home: string, a: Args, by: string) {
  const c = store();
  let ops: Array<NetworkOp | DeviceOp | { op: "suggestAddresses" }>;
  try { ops = (typeof a.ops === "string" ? JSON.parse(a.ops) : a.ops) as typeof ops; } catch { throw new BadRequest("ops is a list of changes"); }
  if (!Array.isArray(ops) || !ops.length) throw new BadRequest("ops is a list of changes");

  let row;
  if (a.option) {
    const id = String(a.option);
    if (splitOptionId(id).homeId !== home) throw new BadRequest(`${id} is not of this home`);
    row = await c.option(id);
    if (row.status !== "open") throw new BadRequest(`${id} was promoted to ${row.promotedTo}; it is closed. Start a new option.`);
    if (a.baseVersion !== undefined && a.baseVersion !== null && Number(a.baseVersion) !== row.version) {
      return { status: "conflict", option: row.id, version: row.version, ...view(await c.options.read(row), limitOf(a)), problems: [] };
    }
  } else {
    const head = await c.head(home);
    if (!head) return { status: "invalid", option: "", version: 0, problems: ["The home has no configuration yet. Start with its spaces (where the devices are), then the network."] };
    const made = await c.createOption(home, versionId(home, head.live), String(a.label ?? "").trim() || "Network", by);
    row = await c.option(made.id);
  }
  const before = await c.options.read(row);

  let ttl = before;
  const refs: Record<string, string> = {};
  const problems: string[] = [];
  for (const [i, op] of ops.entries()) {
    const at = ops.length > 1 ? `Change ${i + 1} (${(op as { op?: string })?.op ?? "?"}): ` : "";
    let r: { ttl: string; refs: Record<string, string>; problems: string[] };
    if (op?.op === "suggestAddresses") {
      const s = suggestAddresses(readNetwork(ttl));
      if (!s.ops.length) { if (s.left.length) { problems.push(at + s.left.join(" ")); break; } continue; }
      r = applyNetwork(ttl, s.ops, { homeId: home, refs });
    } else if (isNetworkOp(op)) r = applyNetwork(ttl, [op], { homeId: home, refs });
    else if (isDeviceOp(op)) r = applyDevices(ttl, [op], { homeId: home, refs });
    else { problems.push(`${at}${(op as { op?: string })?.op ?? "?"} is not a change: ${[...NETWORK_TYPES.ops, "suggestAddresses"].join(", ")}.`); break; }
    if (r.problems.length) { problems.push(...r.problems.map((p) => at + p)); break; }
    ttl = r.ttl; Object.assign(refs, r.refs);
  }
  if (problems.length) return { status: "invalid", option: row.id, version: row.version, ...view(before, limitOf(a)), problems };
  const saved = await c.options.write(row, ttl, by, { trusted: true });
  if (saved.status === "conflict") return { status: "conflict", option: row.id, version: saved.current.version, ...view(before, limitOf(a)), problems: [] };
  if (saved.status === "invalid") return { status: "invalid", option: row.id, version: row.version, ...view(before, limitOf(a)), problems: saved.problems };
  return { status: "ok", option: row.id, version: saved.version, refs, ...view(ttl, limitOf(a)), problems: [] };
}
