import { describe, expect, it } from "vitest";
import { isWrite, run } from "../../amplify/functions/labels/handler.ts";

// A person's labels (darkfactory ADR 0024, copied from Maker-5's): the queue,
// folders and designed labels, on a table faked in memory. Owners, codes,
// organisations and homes are invented.

function memory() {
  const rows = new Map();
  const k = (o, i) => `${o}\u0000${i}`;
  return {
    rows,
    async get(o, i) { return rows.get(k(o, i)); },
    async put(r) { rows.set(k(r.owner, r.id), structuredClone(r)); },
    async del(o, i) { rows.delete(k(o, i)); },
    async list(o, p) { return [...rows.values()].filter((r) => r.owner === o && r.id.startsWith(p)); },
  };
}
const O1 = "o-example1abc";
const H1 = "h-example1abc";
const me = (owner = "sub-ann") => ({ owner, tenants: new Set([O1]), homes: async () => new Set([H1]) });

describe("labels", () => {
  it("keeps one queue for code labels from an organisation and designed labels", async () => {
    const db = memory();
    const f = await run("saveFolder", { name: "Christmas" }, me(), db);
    const d = await run("saveDesign", { folderId: f.id, name: "Tree", w: 50, h: 25,
      els: [{ t: "text", x: 5, y: 10, text: "Joyeux Noël", size: 4 }, { t: "symbol", x: 30, y: 2, id: "scene/christmas-tree", size: 18 }] }, me(), db);
    await run("enqueue", { items: [{ code: "k3v9j6", size: "box", tenantId: O1, title: "Box 1", family: "dhc" }, { designId: d.id, copies: 3 }] }, me(), db);
    await run("enqueue", { items: [{ code: "K3V9J6", size: "box", tenantId: O1 }, { designId: d.id }] }, me(), db);
    const q = await run("queue", {}, me(), db);
    expect(q.map((j) => [j.kind, j.copies]).sort()).toEqual([["code", 1], ["design", 4]]);
    await run("dequeue", { ids: [{ id: `j-d-${d.id}`, copies: 3 }] }, me(), db);
    expect((await run("queue", {}, me(), db)).find((j) => j.kind === "design").copies).toBe(1);
    expect(await run("clearQueue", {}, me(), db)).toEqual({ removed: 2 });
  });

  it("shows each person only their own labels", async () => {
    const db = memory();
    const f = await run("saveFolder", { name: "Mine" }, me("sub-ann"), db);
    expect(await run("folders", {}, me("sub-bob"), db)).toEqual([]);
    await expect(run("saveDesign", { folderId: f.id, w: 20, h: 10 }, me("sub-bob"), db)).rejects.toThrow(/No such folder/);
  });

  it("keeps a designed label as data only, in range", async () => {
    const db = memory();
    const f = await run("saveFolder", { name: "Board" }, me(), db);
    const bad = [
      [{ t: "svg", d: "<script>" }, /text, symbol, qr, line or rect/],
      [{ t: "symbol", x: 1, y: 1, id: "<b>x</b>", size: 5 }, /symbol is named/],
      [{ t: "text", x: 1, y: 1, text: "x".repeat(201), size: 3 }, /at most 200/],
      [{ t: "text", x: 999, y: 1, text: "far", size: 3 }, /x is a number/],
      [{ t: "text", x: 1, y: 1, text: "r", size: 3, rot: 45 }, /rot is/],
      [{ t: "rect", x: 1, y: 1, w: 3, h: 3, fill: "url(#x)" }, /fill is one of/],
    ];
    for (const [el, why] of bad) await expect(run("saveDesign", { folderId: f.id, w: 40, h: 20, els: [el] }, me(), db)).rejects.toThrow(why);
    const ok = await run("saveDesign", { folderId: f.id, w: 40, h: 20, els: [
      { t: "qr", x: 1, y: 1, size: 12, data: "https://example.org/x", extra: 1 },
      { t: "rect", x: 20, y: 1, w: 3, h: 15, line: 0, fill: "#7B4A21" },
    ] }, me(), db);
    expect(ok.els).toEqual([{ t: "qr", x: 1, y: 1, size: 12, data: "https://example.org/x" },
      { t: "rect", x: 20, y: 1, w: 3, h: 15, line: 0, fill: "#7b4a21" }]);
  });

  it("names one of the person's organisations on a code label, and keeps a folder that has labels", async () => {
    const db = memory();
    await expect(run("enqueue", { items: [{ code: "ABCD12", size: "box", tenantId: "o-someoneelse" }] }, me(), db)).rejects.toThrow(/not one of yours/);
    await expect(run("enqueue", { items: [{ code: "ABCD12", size: "huge" }] }, me(), db)).rejects.toThrow(/size is one of/);
    const f = await run("saveFolder", { name: "Keep" }, me(), db);
    const d = await run("saveDesign", { folderId: f.id, w: 20, h: 10 }, me(), db);
    await expect(run("deleteFolder", { id: f.id }, me(), db)).rejects.toThrow(/still has labels/);
    await run("enqueue", { items: [{ designId: d.id }] }, me(), db);
    await run("deleteDesign", { id: d.id }, me(), db);
    expect(await run("queue", {}, me(), db)).toEqual([]);
    expect(await run("deleteFolder", { id: f.id }, me(), db)).toEqual({ id: f.id, deleted: true });
  });

  it("gives a folder a home the person keeps, and replaces a board folder's labels at once", async () => {
    const db = memory();
    await expect(run("saveFolder", { name: "Not mine", homeId: "h-someoneelse" }, me(), db)).rejects.toThrow(/not one of yours/);
    const f = await run("saveFolder", { name: "DE-DEMO · board labels", homeId: H1, kind: "board" }, me(), db);
    expect(f).toMatchObject({ homeId: H1, kind: "board" });
    const strip = (n) => ({ name: `Row ${n}`, w: 175, h: 30, els: [{ t: "text", x: 2, y: 10, text: `Q${n}`, size: 3 }] });
    const first = await run("replaceDesigns", { folderId: f.id, designs: [strip(1), strip(2)] }, me(), db);
    await run("enqueue", { items: [{ designId: first.ids[0] }] }, me(), db);
    const again = await run("replaceDesigns", { folderId: f.id, designs: [strip(1)] }, me(), db);
    expect(again.removed).toBe(2);
    expect((await run("designs", { folderId: f.id }, me(), db)).map((d) => d.id)).toEqual(again.ids);
    expect(await run("queue", {}, me(), db)).toEqual([]);              // the old labels' queue entries went with them
    // one bad label: nothing is written
    await expect(run("replaceDesigns", { folderId: f.id, designs: [strip(3), { w: 999, h: 10 }] }, me(), db)).rejects.toThrow(/width/);
    expect((await run("designs", { folderId: f.id }, me(), db)).map((d) => d.id)).toEqual(again.ids);
  });

  it("allows up to 200 elements on a label, for a full board strip", async () => {
    const db = memory();
    const f = await run("saveFolder", { name: "Board" }, me(), db);
    const els = Array.from({ length: 200 }, (_, i) => ({ t: "line", x: i % 40, y: 0, x2: i % 40, y2: 5, w: 0.2 }));
    await expect(run("saveDesign", { folderId: f.id, w: 40, h: 20, els }, me(), db)).resolves.toBeTruthy();
    await expect(run("saveDesign", { folderId: f.id, w: 40, h: 20, els: [...els, els[0]] }, me(), db)).rejects.toThrow(/at most 200/);
  });

  it("keeps a drawing frame: A4 or A3, its fields and one drawing area, never queued as a label", async () => {
    const db = memory();
    const f = await run("saveFolder", { name: "Frames" }, me(), db);
    const els = [{ t: "rect", x: 20, y: 10, w: 267, h: 190, line: 0.5 }, { t: "field", x: 180, y: 195, key: "title", size: 4, bold: true },
      { t: "area", x: 25, y: 15, w: 257, h: 140 }];
    const d = await run("saveDesign", { folderId: f.id, name: "D-LAB-5 A4", kind: "frame", w: 297, h: 210, els }, me(), db);
    expect(d.kind).toBe("frame");
    expect(d.els.map((e) => e.t)).toEqual(["rect", "field", "area"]);
    await expect(run("saveDesign", { folderId: f.id, name: "Odd", kind: "frame", w: 300, h: 200, els }, me(), db)).rejects.toThrow(/A4 or A3/);
    await expect(run("saveDesign", { folderId: f.id, name: "No area", kind: "frame", w: 297, h: 210, els: els.slice(0, 2) }, me(), db)).rejects.toThrow(/one drawing area/);
    await expect(run("saveDesign", { folderId: f.id, name: "Bad key", kind: "frame", w: 297, h: 210, els: [...els, { t: "field", x: 1, y: 1, key: "password", size: 3 }] }, me(), db)).rejects.toThrow(/A field/);
    await expect(run("saveDesign", { folderId: f.id, name: "Label", w: 50, h: 25, els: [{ t: "field", x: 1, y: 5, key: "title", size: 3 }] }, me(), db)).rejects.toThrow(/belong to a frame/);
    await expect(run("enqueue", { items: [{ designId: d.id }] }, me(), db)).rejects.toThrow(/drawing frame/);
  });

  it("tells a write by the field Gen 2 puts at the top of the event, or by info", () => {
    expect(isWrite({ fieldName: "changeLabels" })).toBe(true);
    expect(isWrite({ fieldName: "labels" })).toBe(false);
    expect(isWrite({ info: { fieldName: "changeLabels" } })).toBe(true);
  });
});
