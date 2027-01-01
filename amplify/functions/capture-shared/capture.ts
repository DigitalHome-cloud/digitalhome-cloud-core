/**
 * Recording the as-is of a home on a phone (darkfactory ADR 0029): a capture
 * link, the draft a walk through the house fills, and the ops that turn a
 * draft into a baseline planning option. Pure: no AWS (store.ts keeps them).
 *
 *   a link       one home, one draft, a token only its hash is kept of, an
 *                expiry, open or withdrawn; it may only add to its draft
 *   a draft      open → submitted (the inbox) → taken (into an option) → done
 *   a stage      the step of the loop it was started from: a design walk holds
 *                wishes only, every other walk what is there
 *   an entry     room → function → device, notes, barcode, photos; one per
 *                thing seen, saved as it is made. Or a room's measurements, or
 *                a wish: neither ever becomes a device by itself
 *   baselineOps  a draft as spatial ops (the new rooms) and device ops
 *                (device-shared), with claude.ai's additions
 */
import { createHash, randomBytes } from "node:crypto";
import { FUNCTIONS } from "./functions.generated";

export class CaptureRefused extends Error {}

export const LIMIT = { entries: 500, photos: 10, label: 80, notes: 2000, barcode: 64, comment: 2000, comments: 200, hours: 72 };
export const DEFAULT_HOURS = 12;
const SHA256 = /^[0-9a-f]{64}$/;
const IRI = /^https:\/\/digitalhome\.cloud\/instance\/h-[a-z0-9]{4,40}\/[a-z]+\/[a-z]+-[a-z0-9]{4,40}$/;

/* --------------------------------------------------------------- links -- */

export const STAGES = ["observe", "design", "build", "run"] as const;
export type Stage = (typeof STAGES)[number];
export type Status = "open" | "submitted" | "taken" | "done";
export interface LinkRow {
  /** The link's and its draft's id: c-xxxxxxxx. */
  id: string; homeId: string; smartHomeId?: string; label: string;
  keyHash: string; createdAt: string; createdBy: string;
  /** Epoch seconds; also the table's TTL once a draft is done or the link withdrawn long ago. */
  expiresAt: number; withdrawn?: boolean;
  status: Status; entries: number; submittedAt?: string; takenAt?: string; option?: string;
  /** Where the phone's rooms and devices come from: an open option (<homeId>-pNN), or none for the live configuration. The baseline goes into that option. */
  source?: string;
  /** The step of the loop it was started from; none on the first walks, which read as observe. */
  stage?: Stage;
}

const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
export const mintId = (kind: string, n = 8) => {
  const b = randomBytes(n);
  return `${kind}-${[...b].map((x) => alphabet[x % alphabet.length]).join("")}`;
};
/** The token the QR code carries: 32 random bytes. Only its hash is stored. */
export const mintKey = () => randomBytes(32).toString("base64url");
export const hashKey = (key: string) => createHash("sha256").update(String(key)).digest("hex");

/** May this link still add to its draft? Why not, if not. */
export function linkRefusal(row: LinkRow | null, now = Date.now(), forWriting = true): string | null {
  if (!row) return "This link is not known. Ask for a new QR code on the desktop.";
  if (row.withdrawn) return "This link was withdrawn on the desktop.";
  if (row.expiresAt * 1000 < now) return "This link has expired. Ask for a new QR code on the desktop.";
  if (forWriting && row.status !== "open") return "This walk was handed in; it can be read, not changed.";
  return null;
}

export const shownLink = (r: LinkRow) => ({
  id: r.id, label: r.label, createdAt: r.createdAt, createdBy: r.createdBy, expiresAt: new Date(r.expiresAt * 1000).toISOString(),
  withdrawn: Boolean(r.withdrawn), status: r.status, entries: r.entries,
  ...(r.submittedAt ? { submittedAt: r.submittedAt } : {}), ...(r.takenAt ? { takenAt: r.takenAt } : {}), ...(r.option ? { option: r.option } : {}),
  ...(r.source ? { source: r.source } : {}), ...(r.stage ? { stage: r.stage } : {}),
});

/* --------------------------------------------------------------- drafts -- */

export interface Comment { at: string; by: string; text: string }
export const WANTS = ["add", "change", "move", "remove"] as const;
export interface Entry {
  id: string; at: string;
  /** None: a device that is there. "measure": the room's size. "wish": what the person would like, not there (yet). */
  kind?: "measure" | "wish";
  /** Of a measure, in metres. */
  measures?: { length?: number; width?: number; height?: number };
  /** Of a wish. */
  want?: (typeof WANTS)[number];
  /** An existing space (its IRI), or a new room by name, below a level (its IRI) when known, of a class when known. */
  room: { iri?: string; label: string; level?: string; cls?: string; levelName?: string };
  /** Empty for a measure, and for a wish that names none. Each a level-3 code, or "<code>/other:<text>" / "other:<text>": what it does. Several: one device, several functions. */
  functions: string[];
  /** An existing device (its IRI), or a new one by name; its label is empty for a measure, and for a wish that names none. */
  device: { iri?: string; label: string };
  notes?: string; barcode?: string; photos: string[]; comments?: Comment[];
}
export interface Draft { id: string; homeId: string; label: string; entries: Entry[]; comments: Comment[] }

const text = (v: unknown, what: string, max: number, optional = false): string | undefined => {
  const t = String(v ?? "").trim();
  if (!t) { if (optional) return undefined; throw new CaptureRefused(`${what} is needed.`); }
  if (t.length > max) throw new CaptureRefused(`${what} is at most ${max} characters.`);
  return t;
};
const LEVEL3 = new Set(FUNCTIONS.filter((f) => f.level === 3).map((f) => f.code));
const PATHS = new Set(FUNCTIONS.filter((f) => f.level < 3).map((f) => f.code));

/** A function as picked: a device type, or "other" at any level with its words. */
export function checkFunction(raw: unknown): string {
  const s = String(raw ?? "").trim();
  if (LEVEL3.has(s)) return s;
  const m = /^(?:(.+)\/)?other:(.+)$/.exec(s);
  if (m && (!m[1] || PATHS.has(m[1]))) return `${m[1] ? `${m[1]}/` : ""}other:${text(m[2], "What it is", LIMIT.label)}`;
  throw new CaptureRefused(`${s || "A function"} is no device type; pick one, or say what it is under other.`);
}

/** An entry as the phone sends it, checked; `id` and `at` kept from the draft when it is a change. */
export function checkEntry(raw: Partial<Entry> & Record<string, unknown>, home: string, was?: Entry, stage?: Stage): Entry {
  const kind = raw.kind || undefined;
  if (kind && kind !== "measure" && kind !== "wish") throw new CaptureRefused("An entry is a device, a measure or a wish.");
  if (stage === "design" && kind !== "wish") throw new CaptureRefused("A design walk holds wishes; record what is there on an observe walk.");
  if (stage !== "design" && kind === "wish") throw new CaptureRefused("Wishes go on a design walk.");
  const ownIri = (v: unknown, what: string) => {
    const s = String(v ?? "");
    if (!IRI.test(s) || !s.includes(`/instance/${home}/`)) throw new CaptureRefused(`${what} is not of this home.`);
    return s;
  };
  const r = (raw.room ?? {}) as Entry["room"];
  const room: Entry["room"] = { label: text(r.label, "The room", LIMIT.label)! };
  if (r.iri) room.iri = ownIri(r.iri, "The room");
  else {
    if (r.level) room.level = ownIri(r.level, "The level");
    else { const n = text(r.levelName, "The floor", LIMIT.label, true); if (n) room.levelName = n; }
    if (r.cls) { if (!/^(rec|dhc):[A-Za-z]+$/.test(String(r.cls))) throw new CaptureRefused("A room's kind is rec:… or dhc:…."); room.cls = String(r.cls); }
  }
  const fs = Array.isArray(raw.functions) && kind !== "measure" ? raw.functions : [];
  if ((!fs.length && !kind) || fs.length > 6) throw new CaptureRefused("Pick 1 to 6 functions.");
  const d = (raw.device ?? {}) as Entry["device"];
  const device: Entry["device"] = { label: kind === "measure" ? "" : text(d.label, "The device's name", LIMIT.label, kind === "wish") ?? "" };
  if (d.iri && kind !== "measure") device.iri = ownIri(d.iri, "The device");
  const photos = Array.isArray(raw.photos) ? raw.photos.map((p) => String(p).toLowerCase()) : [];
  if (photos.length > LIMIT.photos) throw new CaptureRefused(`At most ${LIMIT.photos} photos for one thing.`);
  for (const p of photos) if (!SHA256.test(p)) throw new CaptureRefused("A photo is named by its SHA-256.");
  const e: Entry = {
    id: was?.id ?? mintId("e"), at: was?.at ?? new Date().toISOString(), room, functions: [...new Set(fs.map(checkFunction))], device, photos: [...new Set(photos)],
  };
  const notes = text(raw.notes, "Notes", LIMIT.notes, true); if (notes) e.notes = notes;
  const barcode = text(raw.barcode, "A barcode", LIMIT.barcode, true); if (barcode) e.barcode = barcode;
  if (kind) e.kind = kind;
  if (kind === "measure") e.measures = checkMeasures(raw.measures);
  if (kind === "wish") {
    if (!WANTS.includes(raw.want as never)) throw new CaptureRefused("A wish is to add, change, move or remove something.");
    e.want = raw.want;
    if (!notes && !e.functions.length && !device.label && !device.iri) throw new CaptureRefused("Say what you would like.");
  }
  if (was?.comments?.length) e.comments = was.comments;
  return e;
}

function checkMeasures(raw: unknown): NonNullable<Entry["measures"]> {
  const out: NonNullable<Entry["measures"]> = {};
  for (const k of ["length", "width", "height"] as const) {
    const v = (raw as Record<string, unknown> | undefined)?.[k];
    if (v === undefined || v === null || v === "") continue;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0.1 || n > 100) throw new CaptureRefused("A measurement is in metres, 0.1 to 100.");
    out[k] = Math.round(n * 1000) / 1000;
  }
  if (!Object.keys(out).length) throw new CaptureRefused("Give at least one measurement.");
  return out;
}

/** Add or change an entry (by its id); a draft holds at most LIMIT.entries. */
export function saveEntry(d: Draft, raw: Partial<Entry> & Record<string, unknown>, stage?: Stage): Entry {
  const was = raw.id ? d.entries.find((x) => x.id === raw.id) : undefined;
  if (raw.id && !was) throw new CaptureRefused("That entry is not in this walk.");
  if (!was && d.entries.length >= LIMIT.entries) throw new CaptureRefused(`A walk holds at most ${LIMIT.entries} things; hand it in and start another.`);
  const e = checkEntry(raw, d.homeId, was, stage);
  if (was) d.entries[d.entries.indexOf(was)] = e; else d.entries.push(e);
  return e;
}

export function comment(d: Draft, by: string, raw: unknown, entry?: unknown): Comment {
  const c: Comment = { at: new Date().toISOString(), by, text: text(raw, "A comment", LIMIT.comment)! };
  const count = d.comments.length + d.entries.reduce((s, e) => s + (e.comments?.length ?? 0), 0);
  if (count >= LIMIT.comments) throw new CaptureRefused(`At most ${LIMIT.comments} comments on a walk.`);
  if (entry) {
    const e = d.entries.find((x) => x.id === entry);
    if (!e) throw new CaptureRefused("That entry is not in this walk.");
    (e.comments ??= []).push(c);
  } else d.comments.push(c);
  return c;
}

/* ------------------------------------------------------------ baseline -- */

type SpatialAdd = { op: "add"; parent: string; cls: string; label: string; ref: string };
type DeviceOp = Record<string, unknown> & { op: string };

/**
 * A draft as ops into a baseline option. New rooms (by name and level) become
 * spatial adds with refs `room-1`, `room-2`, …; the device ops name them as
 * "$room-1", to be replaced by what the spaces change made. A new device is
 * added in its room with its functions, notes and barcode (photos are named in
 * the notes); an existing one gets the functions it lacked and the notes.
 * A measured room is made when it is new; its measurements come back in
 * `measured`, for the plan. Wishes are never part of a baseline.
 * `skip`: entry ids to leave out. A new room without a level is refused:
 * claude.ai names the level (spatialFirst) or skips it.
 */
export function baselineOps(d: Draft, o: { skip?: string[]; levelFor?: Record<string, string>; existing?: Record<string, { functions: string[]; notes?: string }> } = {}) {
  const skip = new Set(o.skip ?? []);
  const spaces: SpatialAdd[] = [];
  const roomRef = new Map<string, string>();
  const devices: DeviceOp[] = [];
  const measured: Array<{ room: string; label: string; measures: NonNullable<Entry["measures"]>; notes?: string }> = [];
  const problems: string[] = [];
  for (const e of d.entries) {
    if (skip.has(e.id) || e.kind === "wish") continue;
    let room: string;
    if (e.room.iri) room = e.room.iri;
    else {
      const level = e.room.level ?? o.levelFor?.[e.room.label];
      if (!level) {
        problems.push(`${e.device.label || "Measurements"}: the new room ${e.room.label}${e.room.levelName ? ` (on "${e.room.levelName}")` : ""} has no level yet; make the level with change_spaces and name it in levelFor, or skip ${e.id}.`);
        continue;
      }
      const key = `${level}|${e.room.label.toLowerCase()}`;
      if (!roomRef.has(key)) {
        const ref = `room-${roomRef.size + 1}`;
        roomRef.set(key, ref);
        spaces.push({ op: "add", parent: level, cls: e.room.cls ?? "rec:Room", label: e.room.label, ref });
      }
      room = `$${roomRef.get(key)}`;
    }
    if (e.kind === "measure") {
      measured.push({ room, label: e.room.label, measures: e.measures!, ...(e.notes ? { notes: e.notes } : {}) });
      continue;
    }
    const fns = e.functions.map((f) => (f.includes("other:") ? `other:${f.split("other:")[1]}` : f));
    const said = [
      e.notes,
      e.functions.filter((f) => f.includes("/other:")).map((f) => `${f.split("/other:")[0]}: ${f.split("other:")[1]}`).join("; ") || undefined,
      e.photos.length ? `Photos: ${e.photos.map((p) => p.slice(0, 12)).join(", ")}` : undefined,
      ...(e.comments ?? []).map((c) => `${c.by}: ${c.text}`),
    ].filter(Boolean).join("\n");
    if (e.device.iri) {
      const had = o.existing?.[e.device.iri];
      const all = [...new Set([...(had?.functions ?? []), ...fns])];
      devices.push({ op: "setRoomDevice", device: e.device.iri, functions: all, ...(e.room.iri || room.startsWith("$") ? { room } : {}),
        ...(said ? { notes: [had?.notes, said].filter(Boolean).join("\n").slice(0, LIMIT.notes) } : {}), ...(e.barcode ? { barcode: e.barcode } : {}) });
    } else {
      devices.push({ op: "addRoomDevice", label: e.device.label, room, functions: fns, ref: e.id,
        ...(said ? { notes: said.slice(0, LIMIT.notes) } : {}), ...(e.barcode ? { barcode: e.barcode } : {}) });
    }
  }
  return { spaces, devices, measured, problems };
}

/** The device ops with "$room-n" replaced by what the spaces change made. */
export const withRooms = <T extends object>(ops: T[], made: Record<string, string>): T[] =>
  ops.map((op) => {
    const { room } = op as { room?: unknown };
    return typeof room === "string" && room.startsWith("$") && made[room.slice(1)] ? { ...op, room: made[room.slice(1)] } : op;
  });
