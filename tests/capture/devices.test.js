// The devices in the rooms and what hangs on each circuit (darkfactory ADR 0029):
// the function vocabulary in step, room-device ops, end points on circuits.
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { Parser, Store } from "n3";
import { generated } from "../../scripts/capture-functions.mjs";
import { FUNCTIONS } from "../../amplify/functions/capture-shared/functions.generated.ts";
import { applyDevices, readDevices } from "../../amplify/functions/device-shared/device.ts";
import { applyBoards, boardFindings, readBoards } from "../../amplify/functions/board-shared/board.ts";
import { readSpatial } from "../../amplify/functions/spatial-shared/spatial.ts";

const H = "h-example01";
const I = `https://digitalhome.cloud/instance/${H}`;
const SPACES = `
@prefix dhc: <https://digitalhome.cloud/ontology#> .
@prefix rec: <https://w3id.org/rec#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
<${I}/site/site-aaaaaaaa> a dhc:DigitalHome ; rdfs:label "Our home" ; rec:hasPart <${I}/building/building-bbbbbbbb> .
<${I}/building/building-bbbbbbbb> a dhc:DetachedHouse ; rdfs:label "House" ; rec:isPartOf <${I}/site/site-aaaaaaaa> ; rec:hasPart <${I}/level/level-eg000000> .
<${I}/level/level-eg000000> a rec:Level ; rdfs:label "Ground floor" ; rec:isPartOf <${I}/building/building-bbbbbbbb> ; rec:hasPart <${I}/room/room-kitchen0> , <${I}/room/room-living0> .
<${I}/room/room-kitchen0> a dhc:Kitchen ; rdfs:label "Kitchen" ; rec:isPartOf <${I}/level/level-eg000000> .
<${I}/room/room-living0> a rec:LivingRoom ; rdfs:label "Living room" ; rec:isPartOf <${I}/level/level-eg000000> .
`;
const quads = (ttl) => new Store(new Parser().parse(ttl));
const ok = (r) => { expect(r.problems).toEqual([]); return r.ttl; };
const read = (f) => fs.readFileSync(new URL(`../../${f}`, import.meta.url), "utf8");

describe("the function vocabulary", () => {
  it("is in step with its generated copy", () => {
    expect(read("amplify/functions/capture-shared/functions.generated.ts")).toBe(generated());
  });

  it("has six functions, each controlled and passive, and device types with a class and a symbol", () => {
    expect(FUNCTIONS.filter((f) => f.level === 1).map((f) => f.code)).toEqual(["actuators", "sensors", "sockets", "appliances", "network", "other"]);
    for (const top of FUNCTIONS.filter((f) => f.level === 1)) {
      expect(FUNCTIONS.filter((f) => f.level === 2 && f.code.startsWith(`${top.code}/`)).map((f) => f.code.split("/")[1])).toEqual(["controlled", "passive"]);
    }
    const types = FUNCTIONS.filter((f) => f.level === 3);
    expect(types.length).toBeGreaterThan(40);
    for (const t of types) {
      expect(t.class).toMatch(/^(brick|rec|dhc|s223):/);
      expect(t.symbol).toMatch(/^(nfc15100|friendly)\//);
      for (const l of ["en", "de", "fr"]) expect(t.label[l]).toBeTruthy();
      if (t.circuits) expect(t.endpoint).toBeTruthy();
    }
  });
});

describe("devices in the rooms", () => {
  it("adds devices to rooms, keeping the spaces, and they show in the spatial tree", () => {
    const ttl = ok(applyDevices(SPACES, [
      { op: "addRoomDevice", label: "Ceiling light", room: "room-kitchen0", functions: ["actuators/passive/light"], ref: "l" },
      { op: "addRoomDevice", label: "TV", room: "room-living0", functions: ["appliances/controlled/tv"], notes: "Samsung, about 55 inch", barcode: "8806094" },
    ], { homeId: H }));
    for (const q of quads(SPACES).getQuads(null, null, null, null)) expect(quads(ttl).has(q)).toBe(true);
    const d = readDevices(ttl);
    expect(d.map((x) => [x.label, x.room?.label, x.functions, x.types])).toEqual([
      ["Ceiling light", "Kitchen", ["actuators/passive/light"], ["brick:Luminaire"]],
      ["TV", "Living room", ["appliances/controlled/tv"], ["s223:Television"]],
    ]);
    expect(d[1]).toMatchObject({ notes: "Samsung, about 55 inch", barcode: "8806094" });
    const tree = readSpatial(ttl);
    const find = (list) => { for (const n of list ?? []) { if (n.label === "Kitchen") return n; const k = find(n.children); if (k) return k; } return null; };
    const kitchen = find([tree.site, ...tree.loose].filter(Boolean));
    expect(kitchen.located.map((x) => x.label)).toEqual(["Ceiling light"]);
  });

  it("keeps a device with several functions as one node, and an other function with its text", () => {
    const ttl = ok(applyDevices(SPACES, [
      { op: "addRoomDevice", label: "Smoke and CO detector", room: "room-kitchen0", functions: ["sensors/passive/smoke", "sensors/passive/co"] },
      { op: "addRoomDevice", label: "Aquarium pump", room: "room-living0", functions: ["other:aquarium pump"] },
    ], { homeId: H }));
    const d = readDevices(ttl);
    expect(d).toHaveLength(2);
    const combo = d.find((x) => x.label.startsWith("Smoke"));
    expect(combo.functions).toEqual(expect.arrayContaining(["sensors/passive/smoke", "sensors/passive/co"]));
    expect(combo.types.sort()).toEqual(["brick:CO_Sensor", "brick:Smoke_Detection_Alarm"]);
    expect(d.find((x) => x.label === "Aquarium pump")).toMatchObject({ functions: ["other:aquarium pump"], types: ["brick:Equipment"] });
  });

  it("files a solar inverter as an inverter, and solar panels as panels", () => {
    const ttl = ok(applyDevices(SPACES, [
      { op: "addRoomDevice", label: "Inverter", room: "room-kitchen0", functions: ["other/controlled/inverter"] },
      { op: "addRoomDevice", label: "Panels", room: "room-living0", functions: ["other/controlled/pv"] },
    ], { homeId: H }));
    expect(Object.fromEntries(readDevices(ttl).map((x) => [x.label, x.types])))
      .toEqual({ Inverter: ["brick:Photovoltaic_Inverter"], Panels: ["brick:PV_Panel"] });
  });

  it("changes and removes a device, and refuses what is no device type or no room", () => {
    let ttl = ok(applyDevices(SPACES, [{ op: "addRoomDevice", label: "Socket", room: "room-kitchen0", functions: ["sockets/passive/socket"], ref: "s" }], { homeId: H }));
    const id = readDevices(ttl)[0].id;
    ttl = ok(applyDevices(ttl, [{ op: "setRoomDevice", device: id, label: "Socket by the window", room: "room-living0", functions: ["sockets/controlled/socket"], toVerify: true }], { homeId: H }));
    expect(readDevices(ttl)[0]).toMatchObject({ label: "Socket by the window", room: { label: "Living room" }, functions: ["sockets/controlled/socket"], toVerify: true });
    // the old room no longer lists it
    expect(quads(ttl).getObjects(`${I}/room/room-kitchen0`, "https://w3id.org/rec#isLocationOf", null)).toHaveLength(0);
    expect(applyDevices(ttl, [{ op: "addRoomDevice", label: "X", functions: ["sockets"] }], { homeId: H }).problems[0]).toMatch(/no device type/);
    expect(applyDevices(ttl, [{ op: "addRoomDevice", label: "X", functions: ["sockets/passive/socket"], room: "level-nope" }], { homeId: H }).problems[0]).toMatch(/No such room/);
    ttl = ok(applyDevices(ttl, [{ op: "removeRoomDevice", device: id }], { homeId: H }));
    expect(readDevices(ttl)).toEqual([]);
  });
});

describe("the unit of the inventory a device is", () => {
  it("is REC's asset tag and serial number, one unit to one device, and can be unlinked", () => {
    let ttl = ok(applyDevices(SPACES, [
      { op: "addRoomDevice", label: "Router", room: "room-living0", functions: ["network/controlled/router"], unit: { id: "u-router01", serial: "SN-1" }, ref: "r" },
      { op: "addRoomDevice", label: "TV", room: "room-living0", functions: ["appliances/controlled/tv"], ref: "tv" },
    ], { homeId: H }));
    expect(ttl).toMatch(/rec:assetTag "u-router01"/);
    expect(ttl).toMatch(/rec:serialNumber "SN-1"/);
    const [router, tv] = ["Router", "TV"].map((l) => readDevices(ttl).find((d) => d.label === l));
    expect(router.unit).toEqual({ id: "u-router01", serial: "SN-1" });
    expect(tv.unit).toBeUndefined();
    expect(applyDevices(ttl, [{ op: "setRoomDevice", device: tv.id, unit: { id: "u-router01" } }], { homeId: H }).problems[0]).toMatch(/already Router/);
    ttl = ok(applyDevices(ttl, [{ op: "setRoomDevice", device: tv.id, unit: { id: "u-tv000001" } }, { op: "setRoomDevice", device: router.id, unit: null }], { homeId: H }));
    expect(readDevices(ttl).map((d) => [d.label, d.unit])).toEqual([["Router", undefined], ["TV", { id: "u-tv000001" }]]);
    expect(ttl).not.toMatch(/serialNumber/);
  });
});

describe("end points on circuits", () => {
  const board = (ttl) => ok(applyBoards(ttl, [
    { op: "addBoard", label: "Main board", rows: 2, modulesPerRow: 13, ref: "b" },
    { op: "addRcd", board: "$b", rating: 40, sensitivity: 30, type: "A", ref: "r" },
    { op: "addCircuit", rcd: "$r", label: "Lights", type: "lighting", rating: 10, section: 1.5, curve: "B", ref: "l" },
    { op: "addCircuit", rcd: "$r", label: "Sockets", type: "socket", rating: 20, section: 2.5, ref: "s" },
  ], { homeId: H, country: "FR" }));

  it("hangs devices and new points on a circuit, counts them, and moves and removes them", () => {
    let ttl = ok(applyDevices(SPACES, [{ op: "addRoomDevice", label: "Ceiling light", room: "room-kitchen0", functions: ["actuators/passive/light"] }], { homeId: H }));
    ttl = board(ttl);
    const b = readBoards(ttl);
    const lights = b.circuits.find((c) => c.label === "Lights"), sockets = b.circuits.find((c) => c.label === "Sockets");
    // the trip curve sits on the circuit's own breaker
    expect(b.boards[0].items.find((i) => i.id === lights.breaker).curve).toBe("B");
    const light = readDevices(ttl)[0].id;
    ttl = ok(applyBoards(ttl, [
      { op: "addEndpoint", circuit: lights.id, device: light },
      { op: "addEndpoint", circuit: sockets.id, kind: "socket", label: "Socket by the door", room: "room-kitchen0", function: "sockets/passive/socket", ref: "p" },
      { op: "addEndpoint", circuit: sockets.id, kind: "socket", label: "Socket by the sofa", room: "room-living0" },
    ], { homeId: H, country: "FR" }));
    let c = readBoards(ttl).circuits;
    expect(c.find((x) => x.label === "Lights").endpoints.map((e) => [e.label, e.room?.label, e.functions])).toEqual([["Ceiling light", "Kitchen", ["actuators/passive/light"]]]);
    expect(c.find((x) => x.label === "Sockets").endpoints.map((e) => [e.label, e.kind])).toEqual([["Socket by the door", "socket"], ["Socket by the sofa", "socket"]]);
    expect(c.find((x) => x.label === "Sockets").points).toBe(2);
    expect(boardFindings(ttl, "en", "FR").filter((f) => f.rule === "endpoint-circuit")).toEqual([]);

    // as found: a light on the socket circuit is kept, and warned about
    ttl = ok(applyBoards(ttl, [{ op: "moveEndpoint", item: light, circuit: sockets.id }], { homeId: H }));
    c = readBoards(ttl).circuits;
    expect(c.find((x) => x.label === "Lights").points).toBeUndefined();
    expect(c.find((x) => x.label === "Sockets").points).toBe(3);
    const warn = boardFindings(ttl, "de", "FR").find((f) => f.rule === "endpoint-circuit");
    expect(warn).toMatchObject({ severity: "warning", item: light });
    expect(warn.message).toMatch(/Ceiling light hängt an Sockets/);

    // off the circuit: the device stays in its room; a bare point goes
    const bare = c.find((x) => x.label === "Sockets").endpoints.find((e) => e.label === "Socket by the sofa").id;
    ttl = ok(applyBoards(ttl, [{ op: "removeEndpoint", item: light }, { op: "removeEndpoint", item: bare }], { homeId: H }));
    expect(readDevices(ttl).map((d) => [d.label, d.circuit])).toEqual([["Ceiling light", undefined], ["Socket by the door", sockets.id]]);
  });

  it("refuses an end point on a sub-board feed and a curve that is no curve", () => {
    let ttl = board(SPACES);
    ttl = ok(applyBoards(ttl, [{ op: "addSubBoard", parent: readBoards(ttl).boards[0].id, label: "Garage" }], { homeId: H }));
    const feed = readBoards(ttl).circuits.find((c) => c.type === "sub_board_feed").id;
    expect(applyBoards(ttl, [{ op: "addEndpoint", circuit: feed, kind: "socket", label: "S" }], { homeId: H }).problems[0]).toMatch(/feeds its board/);
    const lights = readBoards(ttl).circuits.find((c) => c.label === "Lights").id;
    expect(applyBoards(ttl, [{ op: "setCircuit", circuit: lights, curve: "Z" }], { homeId: H }).problems[0]).toMatch(/B, C or D/);
    expect(applyBoards(ttl, [{ op: "addEndpoint", circuit: lights, kind: "lamp" }], { homeId: H }).problems[0]).toMatch(/socket, light, switch/);
  });
});
