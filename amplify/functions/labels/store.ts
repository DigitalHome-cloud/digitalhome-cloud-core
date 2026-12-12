// A person's labels (darkfactory ADR 0024; copied from Maker-5's, ADR-0035 and
// ADR-0036 in maker-5-shared): one print queue for every label they print,
// from any of their organisations and homes, and the labels they design, in
// folders; the board labels the Portal builds from a home's configuration
// are designs too, in a folder of that home. Everything here is the person's own: the
// table's key is their Cognito sub, so no rule can hand one person's labels
// to another.
//
// A designed label is data only: a frame in mm and elements made of numbers,
// short texts and symbol ids. No SVG or HTML is stored; the site draws it.

import { randomInt } from "node:crypto";

export class Refused extends Error {}

/** One row of the Labels table (pk owner, sk id). */
export type Row = Record<string, unknown> & { owner: string; id: string };

export interface Db {
  get(owner: string, id: string): Promise<Row | undefined>;
  put(row: Row): Promise<void>;
  del(owner: string, id: string): Promise<void>;
  /** Every row of the owner whose id starts with the prefix. */
  list(owner: string, prefix: string): Promise<Row[]>;
}

const ALPHA = "23456789abcdefghjkmnpqrstuvwxyz";
const mint = (p: string) => `${p}-${Array.from({ length: 10 }, () => ALPHA[randomInt(ALPHA.length)]).join("")}`;

export const SIZES = ["tiny", "tag", "article", "box", "smallbox", "cable"] as const;
export const LIMITS = { jobs: 500, folders: 100, designs: 2000, elements: 200, batch: 200, text: 200, qr: 300, name: 80, copies: 50,
  width: 200, height: 287 };
const CODE = /^[A-Z0-9]{4,12}$/;
const TENANT = /^o-[a-z0-9]{6,40}$/;
const HOME = /^h-[a-z0-9]{6,40}$/;
/** Fills: black, white, the IEC 60445 line conductors (L1 brown, L2 black, L3 grey), neutral blue, a light grey. */
export const FILLS = ["#000000", "#ffffff", "#7b4a21", "#111111", "#8c8c8c", "#1f5fbf", "#e6e6e6"] as const;
const ID = (p: string) => new RegExp(`^${p}-[${ALPHA}]{10}$`);
const SYMBOL = /^[a-z0-9]+(?:[-/:.][a-z0-9]+)*$/;
/**
 * A drawing frame (darkfactory ADR 0030): a design of kind "frame" on A4 or
 * A3, either way round, with the title block's fields bound to the drawing's
 * values and one drawing area. It is never printed as a label.
 */
export const FRAME_SIZES: Record<string, { w: number; h: number }> = {
  "A4-landscape": { w: 297, h: 210 }, "A4-portrait": { w: 210, h: 297 },
  "A3-landscape": { w: 420, h: 297 }, "A3-portrait": { w: 297, h: 420 },
};
export const FRAME_FIELDS = ["title", "project", "smartHomeId", "board", "date", "scale", "author", "checkedBy", "revision", "page", "format", "norm"] as const;

const str = (x: unknown, max: number, what: string): string => {
  const s = String(x ?? "").trim();
  if (s.length > max) throw new Refused(`${what} is at most ${max} characters.`);
  return s;
};
const num = (x: unknown, lo: number, hi: number, what: string, dflt?: number): number => {
  if ((x === undefined || x === null || x === "") && dflt !== undefined) return dflt;
  const n = Number(x);
  if (!Number.isFinite(n) || n < lo || n > hi) throw new Refused(`${what} is a number from ${lo} to ${hi}.`);
  return Math.round(n * 10) / 10;
};
const pick = <T extends string>(x: unknown, allowed: readonly T[], what: string, dflt?: T): T => {
  if ((x === undefined || x === null || x === "") && dflt !== undefined) return dflt;
  if (!allowed.includes(x as T)) throw new Refused(`${what} is one of ${allowed.join(", ")}.`);
  return x as T;
};

/* ---------------------------------------------------------------- designs -- */

export type Element =
  | { t: "text"; x: number; y: number; text: string; size: number; bold?: boolean; align?: "start" | "middle" | "end"; rot?: number }
  | { t: "symbol"; x: number; y: number; id: string; size: number; rot?: number }
  | { t: "qr"; x: number; y: number; size: number; data: string }
  | { t: "line"; x: number; y: number; x2: number; y2: number; w: number }
  | { t: "rect"; x: number; y: number; w: number; h: number; r?: number; line: number; fill?: (typeof FILLS)[number] }
  /** A frame's title-block value, filled in when a drawing is made. */
  | { t: "field"; x: number; y: number; key: (typeof FRAME_FIELDS)[number]; size: number; bold?: boolean; align?: "start" | "middle" | "end"; maxW?: number }
  /** Where a frame's drawing goes. */
  | { t: "area"; x: number; y: number; w: number; h: number };

/** An element as stored: the known fields, in range; anything else is refused. */
export function element(e: unknown, frame: { w: number; h: number; kind?: "frame" }): Element {
  if (!e || typeof e !== "object") throw new Refused("An element is an object.");
  const o = e as Record<string, unknown>;
  const X = (k: string) => num(o[k], -10, frame.w + 10, k);
  const Y = (k: string) => num(o[k], -10, frame.h + 10, k);
  let rot: number | undefined;
  if (o.rot !== undefined && o.rot !== null && Number(o.rot) !== 0) {
    rot = Number(o.rot);
    if (![90, 180, 270].includes(rot)) throw new Refused("rot is 0, 90, 180 or 270.");
  }
  switch (o.t) {
    case "text": {
      const text = str(o.text, LIMITS.text, "A text");
      if (!text) throw new Refused("A text element needs its text.");
      return { t: "text", x: X("x"), y: Y("y"), text, size: num(o.size, 1, 100, "size"),
        ...(o.bold ? { bold: true } : {}), ...(o.align ? { align: pick(o.align, ["start", "middle", "end"] as const, "align") } : {}),
        ...(rot !== undefined ? { rot } : {}) };
    }
    case "symbol": {
      const id = str(o.id, 64, "A symbol id");
      if (!SYMBOL.test(id)) throw new Refused("A symbol is named by its id from the library, such as nfc15100/socket-16a.");
      return { t: "symbol", x: X("x"), y: Y("y"), id, size: num(o.size, 2, 200, "size"), ...(rot !== undefined ? { rot } : {}) };
    }
    case "qr": {
      const data = str(o.data, LIMITS.qr, "A QR code's text");
      if (!data) throw new Refused("A QR code needs its text or link.");
      return { t: "qr", x: X("x"), y: Y("y"), size: num(o.size, 5, 200, "size"), data };
    }
    case "line":
      return { t: "line", x: X("x"), y: Y("y"), x2: X("x2"), y2: Y("y2"), w: num(o.w, 0.1, 5, "w", 0.3) };
    case "rect":
      return { t: "rect", x: X("x"), y: Y("y"), w: num(o.w, 0.5, frame.w + 20, "w"), h: num(o.h, 0.5, frame.h + 20, "h"),
        ...(o.r ? { r: num(o.r, 0, 50, "r") } : {}), line: num(o.line, 0, 5, "line", 0.3),
        ...(o.fill ? { fill: pick(String(o.fill).toLowerCase(), FILLS, "fill") } : {}) };
    case "field":
    case "area":
      if (frame.kind !== "frame") throw new Refused("Fields and the drawing area belong to a frame.");
      if (o.t === "area") return { t: "area", x: X("x"), y: Y("y"), w: num(o.w, 20, frame.w, "w"), h: num(o.h, 20, frame.h, "h") };
      return { t: "field", x: X("x"), y: Y("y"), key: pick(o.key, FRAME_FIELDS, "A field"), size: num(o.size, 1, 20, "size"),
        ...(o.bold ? { bold: true } : {}), ...(o.align ? { align: pick(o.align, ["start", "middle", "end"] as const, "align") } : {}),
        ...(o.maxW ? { maxW: num(o.maxW, 5, frame.w, "maxW") } : {}) };
    default:
      throw new Refused("An element is a text, symbol, qr, line or rect.");
  }
}

export interface Design { id: string; folderId: string; name: string; w: number; h: number; r: number; els: Element[]; at: string; kind?: "frame" }

/** A design's size and kind, checked: a label up to the sticker sizes, a frame A4 or A3 with one drawing area. */
function sized(x: Record<string, unknown>): { w: number; h: number; kind?: "frame" } {
  if (x.kind === "frame") {
    const w = Number(x.w), h = Number(x.h);
    if (!Object.values(FRAME_SIZES).some((f) => f.w === w && f.h === h)) throw new Refused("A frame is A4 or A3 (297 × 210, 420 × 297 mm, either way round).");
    const els = Array.isArray(x.els) ? x.els : [];
    if (els.filter((e) => (e as { t?: string })?.t === "area").length !== 1) throw new Refused("A frame has one drawing area.");
    return { w, h, kind: "frame" };
  }
  if (x.kind !== undefined && x.kind !== null && x.kind !== "") throw new Refused("A design is a label, or a frame.");
  return { w: num(x.w, 5, LIMITS.width, "The width (mm)"), h: num(x.h, 5, LIMITS.height, "The height (mm)") };
}
export interface Folder { id: string; name: string; at: string; homeId?: string; kind?: "board" }
export interface Job {
  id: string; kind: "code" | "design"; at: string; copies: number;
  tenantId?: string; code?: string; title?: string; sub?: string; size?: (typeof SIZES)[number]; family?: "m5" | "dhc";
  designId?: string; w?: number; h?: number;
}

const strip = <T>(r: Row | undefined): T | undefined => {
  if (!r) return undefined;
  const { owner: _o, ...rest } = r;   // eslint-disable-line @typescript-eslint/no-unused-vars
  return rest as unknown as T;
};
const now = () => new Date().toISOString();

export function makeStore(db: Db) {
  async function folder(owner: string, id: string): Promise<Folder> {
    if (!ID("f").test(id)) throw new Refused("A folder is f-… .");
    const f = strip<Folder>(await db.get(owner, id));
    if (!f) throw new Refused("No such folder.");
    return f;
  }
  async function design(owner: string, id: string): Promise<Design> {
    if (!ID("d").test(String(id))) throw new Refused("A label is d-… .");
    const d = strip<Design>(await db.get(owner, String(id)));
    if (!d) throw new Refused("No such label.");
    return d;
  }

  return {
    folders: async (owner: string) => (await db.list(owner, "f-")).map((r) => strip<Folder>(r)!)
      .sort((a, b) => a.name.localeCompare(b.name)),

    async saveFolder(owner: string, f: { id?: string; name?: unknown; homeId?: unknown; kind?: unknown },
      opts: { createOnly?: boolean; homes?: Set<string> } = {}) {
      const name = str(f.name, LIMITS.name, "A folder's name");
      if (!name) throw new Refused("A folder needs a name.");
      const homeId = f.homeId ? String(f.homeId) : undefined;
      if (homeId && (!HOME.test(homeId) || (opts.homes && !opts.homes.has(homeId)))) throw new Refused("That home is not one of yours.");
      const extra = { ...(homeId ? { homeId } : {}), ...(f.kind === "board" ? { kind: "board" as const } : {}) };
      if (f.id) {
        if (opts.createOnly) throw new Refused("From a chat, folders are made, not renamed.");
        const old = await folder(owner, String(f.id));
        const row = { ...old, name, ...extra, at: now() };
        await db.put({ owner, ...row });
        return row;
      }
      if ((await db.list(owner, "f-")).length >= LIMITS.folders) throw new Refused(`At most ${LIMITS.folders} folders.`);
      const row: Folder = { id: mint("f"), name, ...extra, at: now() };
      await db.put({ owner, ...row });
      return row;
    },

    async deleteFolder(owner: string, id: string) {
      await folder(owner, id);
      if ((await db.list(owner, "d-")).some((d) => d.folderId === id)) throw new Refused("The folder still has labels: move or delete them first.");
      await db.del(owner, id);
      return { id, deleted: true };
    },

    designs: async (owner: string, folderId?: string) => (await db.list(owner, "d-")).map((r) => strip<Design>(r)!)
      .filter((d) => !folderId || d.folderId === folderId).sort((a, b) => a.name.localeCompare(b.name)),
    design,

    async saveDesign(owner: string, x: Record<string, unknown>, opts: { createOnly?: boolean } = {}) {
      const { w, h, kind } = sized(x);
      const els = Array.isArray(x.els) ? x.els : [];
      if (els.length > LIMITS.elements) throw new Refused(`A label has at most ${LIMITS.elements} elements.`);
      const name = str(x.name, LIMITS.name, "A label's name") || "Label";
      await folder(owner, String(x.folderId ?? ""));
      const row: Omit<Design, "id"> = { folderId: String(x.folderId), name, w, h, r: num(x.r, 0, 20, "The corner radius", 0),
        els: els.map((e) => element(e, { w, h, kind })), at: now(), ...(kind ? { kind } : {}) };
      let id: string;
      if (x.id) {
        if (opts.createOnly) throw new Refused("From a chat, labels are made, not changed: the person changes them on the site.");
        id = (await design(owner, String(x.id))).id;
      } else {
        if ((await db.list(owner, "d-")).length >= LIMITS.designs) throw new Refused(`At most ${LIMITS.designs} labels.`);
        id = mint("d");
      }
      await db.put({ owner, id, ...row });
      return { id, ...row };
    },

    /**
     * A folder's labels replaced at once: the board labels the Portal builds
     * from a home's configuration (ADR 0024), made again after a change. Every
     * label is checked as saveDesign checks it before anything is written; the
     * folder's old labels (and their queue entries) go.
     */
    async replaceDesigns(owner: string, folderId: string, list: unknown) {
      const f = await folder(owner, folderId);
      if (!Array.isArray(list) || list.length > LIMITS.batch) throw new Refused(`designs is a list of at most ${LIMITS.batch} labels.`);
      const rows = list.map((raw) => {
        const x = (raw ?? {}) as Record<string, unknown>;
        const w = num(x.w, 5, LIMITS.width, "The width (mm)");
        const h = num(x.h, 5, LIMITS.height, "The height (mm)");
        const els = Array.isArray(x.els) ? x.els : [];
        if (els.length > LIMITS.elements) throw new Refused(`A label has at most ${LIMITS.elements} elements.`);
        return { id: mint("d"), folderId: f.id, name: str(x.name, LIMITS.name, "A label's name") || "Label", w, h,
          r: num(x.r, 0, 20, "The corner radius", 0), els: els.map((e) => element(e, { w, h })), at: now() } as Design;
      });
      const all = await db.list(owner, "d-");
      const old = all.filter((d) => d.folderId === f.id);
      if (all.length - old.length + rows.length > LIMITS.designs) throw new Refused(`At most ${LIMITS.designs} labels.`);
      const gone = new Set(old.map((d) => d.id));
      for (const d of old) await db.del(owner, d.id);
      for (const j of await db.list(owner, "j-")) if (gone.has(String(j.designId))) await db.del(owner, j.id);
      for (const r of rows) await db.put({ owner, ...r });
      return { folderId: f.id, ids: rows.map((r) => r.id), removed: old.length };
    },

    async deleteDesign(owner: string, id: string) {
      await design(owner, id);
      await db.del(owner, id);
      for (const j of await db.list(owner, "j-")) if (j.designId === id) await db.del(owner, j.id);
      return { id, deleted: true };
    },

    /* -------------------------------------------------------------- queue -- */

    queue: async (owner: string) => (await db.list(owner, "j-")).map((r) => strip<Job>(r)!)
      .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)),

    /**
     * Add labels. A code in a size is there once (as in the browser before);
     * a designed label is there once too, with its number of copies.
     */
    async enqueue(owner: string, items: unknown, opts: { tenants?: Set<string> } = {}) {
      if (!Array.isArray(items) || !items.length || items.length > 200) throw new Refused("items is a list of 1 to 200 labels.");
      const have = await db.list(owner, "j-");
      if (have.length + items.length > LIMITS.jobs + 200) throw new Refused(`The queue holds at most ${LIMITS.jobs} labels: print some first.`);
      const out: Job[] = [];
      for (const raw of items) {
        const o = (raw ?? {}) as Record<string, unknown>;
        const copies = num(o.copies, 1, LIMITS.copies, "copies", 1);
        let job: Job;
        if (o.designId) {
          const d = await design(owner, String(o.designId));
          if (d.kind === "frame") throw new Refused(`${d.name} is a drawing frame, not a label.`);
          job = { id: `j-d-${d.id}`, kind: "design", designId: d.id, w: d.w, h: d.h, copies, at: now() };
        } else {
          const code = String(o.code ?? "").toUpperCase();
          if (!CODE.test(code)) throw new Refused("A code label needs its code (4 to 12 letters and digits).");
          const size = pick(o.size, SIZES, "size");
          const tenantId = o.tenantId ? String(o.tenantId) : undefined;
          if (tenantId && (!TENANT.test(tenantId) || (opts.tenants && !opts.tenants.has(tenantId))))
            throw new Refused("That organisation is not one of yours.");
          job = { id: `j-c-${size}-${code}`, kind: "code", code, size, copies: 1, at: now(),
            ...(tenantId ? { tenantId } : {}), ...(o.family === "dhc" ? { family: "dhc" as const } : {}),
            ...(o.title ? { title: str(o.title, 120, "A title") } : {}), ...(o.sub ? { sub: str(o.sub, 120, "A subtitle") } : {}) };
        }
        const old = have.find((r) => r.id === job.id);
        if (old) job = { ...job, at: String(old.at), copies: job.kind === "design" ? Math.min(LIMITS.copies, Number(old.copies ?? 1) + copies) : 1 };
        await db.put({ owner, ...job });
        out.push(job);
      }
      return out;
    },

    /** Take labels out: the printed ones, or one removed by hand. `copies` takes only that many of a design. */
    async dequeue(owner: string, ids: unknown) {
      if (!Array.isArray(ids) || ids.length > 1000) throw new Refused("ids is a list of queue entries.");
      let n = 0;
      for (const x of ids) {
        const id = typeof x === "string" ? x : String((x as Record<string, unknown>)?.id ?? "");
        const take = typeof x === "string" ? Infinity : Number((x as Record<string, unknown>)?.copies ?? Infinity);
        if (!id.startsWith("j-")) continue;
        const row = await db.get(owner, id);
        if (!row) continue;
        const left = Number(row.copies ?? 1) - take;
        if (left >= 1) await db.put({ ...row, copies: left }); else await db.del(owner, id);
        n++;
      }
      return { removed: n };
    },

    async clearQueue(owner: string) {
      const rows = await db.list(owner, "j-");
      for (const r of rows) await db.del(owner, r.id);
      return { removed: rows.length };
    },
  };
}

export type Store = ReturnType<typeof makeStore>;

/** For the tests and the handler's own checks. */
export const isFolderId = (x: string) => ID("f").test(x);
export const isDesignId = (x: string) => ID("d").test(x);
