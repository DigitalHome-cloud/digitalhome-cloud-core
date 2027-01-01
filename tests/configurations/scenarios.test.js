// A home's to-be scenarios (darkfactory ADR 0036). Every home, room and price is invented.
import fs from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { HomeConfigs, store, useClients as useConfigs } from "../../amplify/functions/configurations-shared/store.ts";
import * as templates from "../../amplify/functions/templates-shared/store.ts";
import * as market from "../../amplify/functions/market-shared/store.ts";
import { captures, useClients as useCaptures } from "../../amplify/functions/capture-shared/store.ts";
import { change, read } from "../../amplify/functions/configurations-shared/scenarios.ts";
import { changeBoards } from "../../amplify/functions/configurations-shared/boards.ts";
import { overview } from "../../amplify/functions/configurations-shared/api.ts";
import { change as changeCapture } from "../../amplify/functions/configurations-shared/capture.ts";
import { applySpatial } from "../../amplify/functions/spatial-shared/spatial.ts";
import { applyDevices, readDevices } from "../../amplify/functions/device-shared/device.ts";
import { readBoards } from "../../amplify/functions/board-shared/board.ts";
import { carryOver, outsideAreas, rowsFor } from "../../amplify/functions/scenario-shared/scenario.ts";
import { fakeAws } from "./fakes.js";

Object.assign(process.env, {
  HOME_CONFIG_VERSIONS_TABLE_NAME: "HomeConfigVersions", HOME_CONFIG_OPTIONS_TABLE_NAME: "HomeConfigOptions", STORAGE_BUCKET_NAME: "bucket",
  NORM_TEMPLATES_TABLE_NAME: "NormTemplates", MARKET_SELLER_TABLE_NAME: "MarketSeller", CAPTURE_LINKS_TABLE_NAME: "CaptureLinks",
});
const H = "h-abcdefghjk", SH = "FR-00000-ABC1-01";
const ok = (r) => { expect(r.problems).toEqual([]); return r; };
const space = (ttl, ops) => ok(applySpatial(ttl, ops, { homeId: H }));
const dev = (ttl, ops, refs) => ok(applyDevices(ttl, ops, { homeId: H, refs }));

const first = space("", [
  { op: "add", cls: "dhc:DigitalHome", label: "Home", ref: "site" },
  { op: "add", parent: "$site", cls: "dhc:DetachedHouse", label: "House", ref: "b" },
  { op: "add", parent: "$site", cls: "dhc:OutdoorArea", label: "Terrace", ref: "terrace" },
  { op: "add", parent: "$site", cls: "dhc:Garden", label: "Garden", ref: "garden" },
  { op: "add", parent: "$b", cls: "rec:Level", label: "Ground floor", ref: "l" },
  { op: "add", parent: "$l", cls: "dhc:Kitchen", label: "Kitchen", ref: "kitchen" },
  { op: "add", parent: "$l", cls: "rec:Room", label: "Cellar", ref: "cellar" },
]);
const R = first.refs, id = (k) => R[k].split("/").pop();
const AS_IS = dev(first.ttl, [{ op: "addRoomDevice", label: "Oven", room: R.kitchen, functions: ["appliances/passive/oven"], ref: "oven" }], R).ttl;
const LIVE = `<${R.site}> a <https://digitalhome.cloud/ontology#DigitalHome> ; <http://www.w3.org/2000/01/rdf-schema#label> "Home" .`;

let f, c, asIs;
beforeEach(async () => {
  f = fakeAws();
  useConfigs(f.clients); useCaptures(f.clients); templates.useClients(f.clients); market.useClients(f.clients);
  const T = templates.store(), seed = fs.readFileSync(new URL("../../schema/templates/seed/nfc15100-2024.ttl", import.meta.url), "utf8");
  f.objects.set("t.ttl", seed);
  f.table("NormTemplates").set(JSON.stringify(["nfc15100-2024"]), { id: "nfc15100-2024", version: 1, s3Key: "t.ttl" });
  expect(await T.get("nfc15100-2024")).toBeTruthy();
  c = store();
  await c.seedFirstLive(H, LIVE, "user:a");
  const o = await c.createOption(H, `${H}-0001-0000`, "Rooms", "user:a");
  await c.options.write(o, AS_IS, "user:a", { trusted: true });
  asIs = o.id;
});
const ask = (op, args = {}) => read(H, SH, op, args);
const act = (op, args) => change(H, SH, op, args, "user:a");
const make = async (args = {}) => ok(await act("create", { template: "t4", room: id("cellar"), outside: "rcd", areas: [id("terrace"), id("garden")], pump: true, ...args }));
const ttlOf = async (o) => c.options.read(await c.option(o));
const saveAsIs = async (ttl) => c.options.write(await c.option(asIs), ttl, "user:a", { trusted: true });

describe("a scenario from a template", () => {
  it("says what it can be made from, the outside areas among it", async () => {
    const s = await ask("start");
    expect(s.asIs).toMatchObject({ id: asIs, label: "Rooms" });
    expect(s.outside.map((x) => x.label).sort()).toEqual(["Garden", "Terrace"]);
    expect(s.templates.find((t) => t.id === "t4")).toMatchObject({ dwelling: "T4", verified: false });
    expect(s.rooms.map((x) => x.label).sort()).toEqual(["Cellar", "Kitchen"]);
  });

  it("is T4 and the outside on its own RCD, with room to spare and only the draft template's own warning", async () => {
    const r = await make();
    expect(r.label).toBe("Electrical A1");
    const ttl = await ttlOf(r.option), b = readBoards(ttl);
    expect(b.boards).toHaveLength(1);
    expect(b.boards[0]).toMatchObject({ rows: 3, room: { label: "Cellar" } });
    expect(b.boards[0].items.every((i) => i.row)).toBe(true);
    const out = b.circuits.filter((x) => x.rcd === b.circuits.find((y) => y.label === "Outside lighting").rcd);
    expect(out.map((x) => x.label).sort()).toEqual(["Garden pump", "Outside lighting", "Outside sockets"]);
    expect(readDevices(ttl).filter((d) => d.kind).map((d) => `${d.label} @ ${d.room.label}`).sort())
      .toEqual(["Light Garden @ Garden", "Light Terrace @ Terrace", "Socket Garden @ Garden", "Socket Terrace @ Terrace"]);
    const { sides: [s] } = await ask("compare", { a: r.option });
    // the T4 draft hangs 8 circuits on one RCD; DHC's practice keeps it to 6
    expect(s.rules.list.filter((x) => x.severity !== "info").map((x) => x.label)).toEqual(["RCD 2, 40 A 30 mA type A"]);
    expect(await ttlOf(asIs)).toBe(AS_IS);
  });

  it("puts the outside on a sub-board instead, and refuses an area that is none", async () => {
    const b = readBoards(await ttlOf((await make({ outside: "subboard", gate: true })).option));
    expect(b.boards.map((x) => x.label)).toEqual(["T4", "Outside sub-board"]);
    expect(b.boards[1].fedBy.from).toBe(b.boards[0].id);
    await expect(make({ areas: [id("kitchen")] })).rejects.toThrow(/no outside area/);
    await expect(act("create", { template: "t9", outside: "none" })).resolves.toMatchObject({ status: "invalid" });
  });

  it("keeps a fifth of a board free", () => {
    expect([rowsFor(18, 2, 13), rowsFor(24, 2, 13), rowsFor(5, 2, 13)]).toEqual([2, 3, 2]);
  });
});

describe("A and B", () => {
  it("numbers copies and rounds, and compares copies by what differs", async () => {
    const a = (await make()).option;
    const b = ok(await act("copy", { option: a }));
    expect(b.label).toBe("Electrical B1");
    const bb = readBoards(await ttlOf(b.option));
    const hob = bb.circuits.find((x) => x.appliance === "pump");
    ok(await changeBoards(H, SH, { option: b.option, ops: [{ op: "remove", item: hob.id }] }, "user:a"));
    const r = await ask("compare", { a, b: b.option });
    expect(r.differences).toEqual([{ group: "circuit", label: "Garden pump", change: "removed" }]);
    expect(r.sides[0].work.filter((x) => x.group === "circuit")).toHaveLength(r.sides[1].work.filter((x) => x.group === "circuit").length + 1);
    await act("decide", { option: b.option, verdict: "kept", note: "no pump needed" });
    const next = ok(await act("copy", { option: b.option, next: true }));
    expect(next.label).toBe("Electrical A2");
    const l = (await ask("list")).scenarios;
    expect(l.map((x) => [x.label, x.verdict, x.from])).toEqual([["Electrical A1", null, null], ["Electrical B1", "kept", a], ["Electrical A2", null, b.option]]);
  });

  it("matches two built apart by name", async () => {
    const a = (await make()).option, b = (await make({ outside: "none", areas: [], pump: false })).option;
    const d = (await ask("compare", { a, b })).differences;
    expect(d.filter((x) => x.change === "removed").map((x) => x.label)).toContain("Outside lighting");
    expect(d.map((x) => x.label)).not.toContain("Oven");
  });

  it("costs only what is new, with the home's prices; what has none is missing, not free", async () => {
    const a = (await make()).option;
    const before = (await ask("compare", { a })).sides[0].cost;
    expect(before.total).toBe(0);
    expect(before.missing).toBe(before.lines.length);
    expect(before.lines.map((l) => l.key)).not.toContain("appliances/passive/oven");
    const sockets = before.lines.find((l) => l.key === "sockets/passive/outdoor");
    expect(sockets.count).toBe(2);
    await act("price", { key: sockets.key, amount: 12.5 });
    await act("labour", { option: a, lines: [{ label: "Electrician", amount: 400 }] });
    const after = (await ask("compare", { a })).sides[0].cost;
    expect(after).toMatchObject({ material: 25, labour: 400, total: 425, missing: before.missing - 1 });
    await expect(act("price", { key: "x", amount: -1 })).rejects.toThrow(/euros/);
    await expect(act("labour", { option: a, lines: [{ label: "x", amount: "much" }] })).rejects.toThrow(/euros/);
  });

  it("tells which wishes of a Design walk are met, and lets the person say so", async () => {
    const { walk } = await changeCapture(H, SH, "createLink", { stage: "design" }, "user:a", "https://portal.example.org");
    const s = captures(), row = await s.ofHome(H, walk.id), d = await s.readDraft(row);
    const wish = (wid, x) => ({ id: wid, at: "2027-01-01T10:00:00Z", kind: "wish", want: "add", functions: [], device: { label: "" }, photos: [], room: { iri: R.terrace, label: "Terrace" }, ...x });
    d.entries.push(wish("e1", { functions: ["sockets/passive/outdoor"] }), wish("e2", { functions: ["sockets/passive/ev"] }), wish("e3", { notes: "warm light" }));
    await s.writeDraft(d);
    const a = (await make()).option;
    expect((await ask("compare", { a })).sides[0].wishes.total).toBe(0);      // not handed in yet
    await s.setStatus(row, "submitted", {});
    const w = (await ask("compare", { a })).sides[0].wishes;
    expect(w.list.map((x) => x.met)).toEqual([true, false, null]);
    await act("wish", { option: a, wish: w.list[2].id, met: true });
    expect((await ask("compare", { a })).sides[0].wishes).toMatchObject({ total: 3, met: 2, open: 0 });
  });
});

describe("while the as-is goes on", () => {
  it("is behind when more is recorded, and comes up to date with its own work kept", async () => {
    const a = (await make()).option;
    expect((await ask("list")).scenarios[0].behind).toBe(false);
    await saveAsIs(dev(AS_IS, [{ op: "addRoomDevice", label: "Freezer", room: R.cellar, functions: ["appliances/passive/fridge"] }]).ttl);
    expect((await ask("list")).scenarios[0].behind).toBe(true);
    const r = ok(await act("update", { option: a }));
    expect(r.notes).toEqual([]);
    const ttl = await ttlOf(a);
    expect(readDevices(ttl).map((d) => d.label)).toContain("Freezer");
    expect(readBoards(ttl).circuits.map((x) => x.label)).toContain("Outside lighting");
    const { sides: [s] } = await ask("compare", { a });
    expect(s.behind).toBe(false);
    expect(s.work.map((x) => x.label)).not.toContain("Freezer");
  });

  it("names what it could not carry over, and never brings back what it took out", () => {
    const S = dev(AS_IS, [
      { op: "addRoomDevice", label: "Lamp", room: R.garden, functions: ["actuators/passive/wall-light"] },
      { op: "removeRoomDevice", device: readDevices(AS_IS)[0].id },
    ]).ttl;
    const N = dev(space(AS_IS, [{ op: "remove", iri: R.garden }, { op: "rename", iri: R.cellar, label: "Wine cellar" }]).ttl,
      [{ op: "setRoomDevice", device: readDevices(AS_IS)[0].id, notes: "60 cm" }]).ttl;
    const r = carryOver(AS_IS, S, N);
    expect(r.notes).toEqual([{ code: "gone", label: "Garden", what: "Lamp" }]);
    const d = readDevices(r.ttl);
    expect(d.map((x) => x.label)).toEqual(["Lamp"]);
    expect(r.ttl).toMatch(/Wine cellar/);
    expect(r.ttl).not.toMatch(/60 cm/);
    expect(outsideAreas(r.ttl).map((x) => x.label)).toEqual(["Terrace"]);
  });

  it("keeps its own value where both changed one, and says so; a moved device has one room", () => {
    const oven = readDevices(AS_IS)[0].id;
    const S = dev(AS_IS, [{ op: "setRoomDevice", device: oven, label: "New oven", room: R.cellar }]).ttl;
    const N = dev(AS_IS, [{ op: "setRoomDevice", device: oven, label: "Old oven", room: R.terrace }]).ttl;
    const r = carryOver(AS_IS, S, N);
    expect(r.notes.map((n) => [n.code, n.what])).toEqual(expect.arrayContaining([["both", "label"], ["both", "locatedIn"]]));
    expect(readDevices(r.ttl).map((d) => [d.label, d.room.label])).toEqual([["New oven", "Cellar"]]);
    expect(r.ttl.match(/isLocationOf/g)).toHaveLength(1);
  });

  it("goes live only after its as-is did, then onto what is live", async () => {
    const a = (await make()).option;
    expect((await c.promote(a, "user:a")).problems[0]).toMatch(/approve that as-is first/);
    expect((await c.promote(asIs, "user:a")).status).toBe("ok");
    expect((await ask("list")).scenarios[0].behind).toBe(true);
    expect((await c.promote(a, "user:a")).problems[0]).toMatch(/update the scenario/);
    ok(await act("update", { option: a }));
    expect(await c.promote(a, "user:a")).toMatchObject({ status: "ok", version: "0003-0000" });
    await expect(act("labour", { option: a, lines: [] })).rejects.toThrow(/is live/);
  });

  it("is no as-is: a walk and the next scenario never start from one", async () => {
    const a = (await make()).option;
    const { walk } = await changeCapture(H, SH, "createLink", {}, "user:a", "https://portal.example.org");
    expect(walk.source).toBe(asIs);
    await expect(ask("start", { asIs: a })).rejects.toThrow(/is a scenario/);
    expect((await overview(H)).options.map((o) => o.scenario?.letter ?? null)).toEqual([null, "A"]);
  });
});
