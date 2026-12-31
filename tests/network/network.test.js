// A home's network (darkfactory ADR 0032): the LAN, addresses, links, the
// cabinet, the findings and the suggested addresses — on Brick, REC and 223P
// with the DHC gap terms. The case is a real one: an Orange Belgium modem, two
// devolo powerline adapters, a CCU3, a Hue bridge, a washer and a dishwasher.
import { describe, expect, it } from "vitest";
import { Parser, Store } from "n3";
import { applyDevices } from "../../amplify/functions/device-shared/device.ts";
import { readSpatial } from "../../amplify/functions/spatial-shared/spatial.ts";
import {
  applyNetwork, ipNumber, macText, networkFindings, readNetwork, reservations, subnetOf, suggestAddresses,
} from "../../amplify/functions/network-shared/network.ts";
import { cleanScan, compare } from "../../amplify/functions/configurations-shared/network.ts";

const H = "h-example01";
const I = `https://digitalhome.cloud/instance/${H}`;
const SPACES = `
@prefix dhc: <https://digitalhome.cloud/ontology#> .
@prefix rec: <https://w3id.org/rec#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
<${I}/building/building-bbbbbbbb> a dhc:DetachedHouse ; rdfs:label "House" ; rec:hasPart <${I}/level/level-og000000> .
<${I}/level/level-og000000> a rec:Level ; rdfs:label "First floor" ; rec:isPartOf <${I}/building/building-bbbbbbbb> ; rec:hasPart <${I}/room/room-cedrik00> , <${I}/room/room-living0> .
<${I}/room/room-cedrik00> a rec:Bedroom ; rdfs:label "2.4 Cedrik" ; rec:isPartOf <${I}/level/level-og000000> .
<${I}/room/room-living0> a rec:LivingRoom ; rdfs:label "1.4 Wohnzimmer" ; rec:isPartOf <${I}/level/level-og000000> .
`;
const ok = (r) => { expect(r.problems).toEqual([]); return r; };
const graph = (ttl) => new Store(new Parser().parse(ttl));
const REC = "https://w3id.org/rec#", DHC = "https://digitalhome.cloud/ontology#", S223 = "http://data.ashrae.org/standard223#";

/** The home's devices, as the phone walk or the Portal would add them. */
function home() {
  const r = ok(applyDevices(SPACES, [
    { op: "addRoomDevice", ref: "modem", label: "Orange modem", room: "room-cedrik00", functions: ["network/controlled/router"] },
    { op: "addRoomDevice", ref: "plc", label: "devolo 2.4 Cedrik", room: "room-cedrik00", functions: ["other:Powerline adapter"], cls: "brick:Data_Network_Equipment" },
    { op: "addRoomDevice", ref: "ap", label: "devolo 1.4 Wohnzimmer", room: "room-living0", functions: ["network/controlled/access-point"] },
    { op: "addRoomDevice", ref: "ccu", label: "CCU3", room: "room-cedrik00", functions: ["network/controlled/gateway"] },
    { op: "addRoomDevice", ref: "hue", label: "Hue bridge", room: "room-cedrik00", functions: ["network/controlled/gateway"] },
    { op: "addRoomDevice", ref: "washer", label: "Washer", room: "room-living0", functions: ["appliances/passive/washing-machine"] },
    { op: "addRoomDevice", ref: "dish", label: "Dishwasher", room: "room-living0", functions: ["appliances/passive/dishwasher"] },
  ], { homeId: H }));
  return r;
}
/** The network as the modem shows it today: its DHCP range takes the whole subnet, .2–.254. */
function today() {
  const d = home();
  return ok(applyNetwork(d.ttl, [
    { op: "setNetwork", subnet: "192.168.1.0/24", dhcpStart: "192.168.1.2", dhcpEnd: "192.168.1.254" },
    { op: "setAddress", device: "$modem", ip: "192.168.1.1", addressing: "device" },
    { op: "setAddress", device: "$ccu", ip: "192.168.1.2", mac: "B8-27-EB-F0-47-37", addressing: "device" },
    { op: "setAddress", device: "$ap", ip: "192.168.1.3", mac: "f4:06:8d:b5:aa:bf", addressing: "device" },
    { op: "setAddress", device: "$hue", ip: "192.168.1.15", mac: "ec:b5:fa:94:94:4c", hostname: "Phillips-HUE", addressing: "reserved" },
    { op: "setAddress", device: "$washer", ip: "192.168.1.19", mac: "68:3a:48:5a:f8:27", addressing: "dynamic" },
    { op: "setAddress", device: "$dish", mac: "48:26:4c:11:be:aa", addressing: "dynamic" },
    { op: "connect", device: "$plc", to: "$modem", medium: "ethernet" },
    { op: "connect", device: "$ccu", to: "$modem", medium: "ethernet" },
    { op: "connect", device: "$hue", to: "$modem", medium: "ethernet" },
    { op: "connect", device: "$ap", to: "$plc", medium: "powerline" },
    { op: "connect", device: "$washer", to: "$ap", medium: "ethernet" },
    { op: "connect", device: "$dish", to: "$modem", medium: "wifi-2.4" },
  ], { homeId: H, refs: d.refs }));
}

describe("addresses", () => {
  it("reads IPv4 addresses, subnets and MAC addresses", () => {
    expect(ipNumber("192.168.1.15")).toBe(3232235791);
    expect(ipNumber("192.168.1.256")).toBeNull();
    expect(subnetOf("192.168.1.77/24")).toEqual({ base: 3232235776, bits: 24, size: 256 });
    expect(subnetOf("10.0.0.0/8")).toBeNull();
    expect(macText("B8-27-EB-F0-47-37")).toBe("b8:27:eb:f0:47:37");
    expect(macText("b8:27:eb:f0:47")).toBeNull();
  });
});

describe("the network in the configuration graph", () => {
  it("writes Brick, REC and 223P terms, with DHC only for the gaps", () => {
    const r = today();
    const g = graph(r.ttl);
    const lan = g.getSubjects(null, `${REC}EquipmentCollection`, null)[0].value;
    expect(g.getObjects(lan, `${REC}includes`, null)).toHaveLength(7);
    expect(g.getObjects(lan, `${DHC}subnet`, null)[0].value).toBe("192.168.1.0/24");
    expect(g.getObjects(r.refs.ccu, `${REC}MACAddress`, null)[0].value).toBe("b8:27:eb:f0:47:37");
    expect(g.getObjects(r.refs.hue, `${REC}IPAddress`, null)[0].value).toBe("192.168.1.15");
    expect(g.getObjects(r.refs.plc, `${S223}connectedTo`, null)[0].value).toBe(r.refs.ap);
    expect(g.getObjects(r.refs.ap, `${DHC}linkMedium`, null)[0].value).toBe("powerline");
  });

  it("reads the LAN back: gateway, roles, uplinks", () => {
    const n = readNetwork(today().ttl);
    expect(n.subnet).toBe("192.168.1.0/24");
    expect(n.gateway).toMatchObject({ label: "Orange modem", ip: "192.168.1.1" });
    const by = Object.fromEntries(n.devices.map((d) => [d.label, d]));
    expect(by["devolo 2.4 Cedrik"].role).toBe("infrastructure");
    expect(by["CCU3"].role).toBe("infrastructure");
    expect(by["Washer"].role).toBe("device");
    expect(by["Washer"].uplink).toMatchObject({ label: "devolo 1.4 Wohnzimmer", medium: "ethernet" });
    expect(n.devices.slice(0, 5).every((d) => d.role === "infrastructure")).toBe(true);
  });

  it("refuses what isn't so, all or nothing", () => {
    const r = today();
    const bad = (op) => applyNetwork(r.ttl, [op], { homeId: H, refs: r.refs }).problems[0];
    expect(bad({ op: "setNetwork", subnet: "192.168.1.0" })).toMatch(/no subnet/);
    expect(bad({ op: "setNetwork", dhcpStart: "192.168.1.50", dhcpEnd: "192.168.1.20" })).toMatch(/starts after/);
    expect(bad({ op: "setAddress", device: "$hue", ip: "192.168.1" })).toMatch(/no IPv4/);
    expect(bad({ op: "setAddress", device: "$hue", mac: "zz" })).toMatch(/no MAC/);
    expect(bad({ op: "setAddress", device: "$hue", addressing: "static" })).toMatch(/Addressing is/);
    expect(bad({ op: "connect", device: "$plc", to: "$washer" })).toMatch(/already reaches/);
    expect(bad({ op: "connect", device: "$plc", to: "$plc" })).toMatch(/own uplink/);
    expect(bad({ op: "setAddress", device: "room-living0", ip: "192.168.1.9" })).toMatch(/No such device/);
    const two = applyNetwork(r.ttl, [{ op: "setAddress", device: "$hue", hostname: "hue" }, { op: "unmount", device: "nope" }], { homeId: H, refs: r.refs });
    expect(two.problems[0]).toMatch(/^Change 2 \(unmount\)/);
    expect(two.ttl).toBe(r.ttl);
  });

  it("forgets a device's network facts when it leaves, but keeps the device", () => {
    const r = today();
    const n = readNetwork(ok(applyNetwork(r.ttl, [{ op: "leaveNetwork", device: "$washer" }], { homeId: H, refs: r.refs })).ttl);
    expect(n.devices.find((d) => d.label === "Washer")).toBeUndefined();
  });
});

describe("the cabinet", () => {
  it("is a brick:ICT_Rack in a room; what is mounted on it takes its room", () => {
    const r = today();
    const c = ok(applyNetwork(r.ttl, [
      { op: "addCabinet", ref: "shelf", label: "Network shelf", form: "shelf", size: 3, room: "room-living0" },
      { op: "mount", device: "$modem", cabinet: "$shelf", position: 1 },
      { op: "mount", device: "$ccu", cabinet: "$shelf", position: 2 },
      { op: "mount", device: "$hue", cabinet: "$shelf", position: 2 },
    ], { homeId: H, refs: r.refs }));
    const n = readNetwork(c.ttl);
    expect(n.cabinets).toHaveLength(1);
    expect(n.cabinets[0]).toMatchObject({ label: "Network shelf", form: "shelf", size: 3, room: { label: "1.4 Wohnzimmer" } });
    expect(n.cabinets[0].devices.map((d) => [d.label, d.position])).toEqual([["Orange modem", 1], ["CCU3", 2], ["Hue bridge", 2]]);
    expect(n.devices.find((d) => d.label === "CCU3").room.label).toBe("1.4 Wohnzimmer");
    // moving the cabinet moves what is on it
    const m = readNetwork(ok(applyNetwork(c.ttl, [{ op: "setCabinet", cabinet: "$shelf", room: "room-cedrik00" }], { homeId: H, refs: c.refs })).ttl);
    expect(m.devices.find((d) => d.label === "Hue bridge").room.label).toBe("2.4 Cedrik");
    const g = graph(c.ttl);
    expect(g.getObjects(c.refs.ccu, `${REC}mountedOn`, null)[0].value).toBe(c.refs.shelf);
    // on the floor plan the cabinet is in its room, and what is mounted on it says so
    const located = [];
    const walk = (n) => { located.push(...n.located); n.children.forEach(walk); };
    const tree = readSpatial(c.ttl);
    [tree.site, ...tree.loose].filter(Boolean).forEach(walk);
    expect(located.find((l) => l.iri === c.refs.shelf)).toMatchObject({ label: "Network shelf", types: expect.arrayContaining(["brick:ICT_Rack"]) });
    expect(located.find((l) => l.iri === c.refs.ccu).on).toBe(c.refs.shelf);
    expect(located.find((l) => l.label === "Washer").on).toBeUndefined();
  });

  it("keeps height units apart in a rack", () => {
    const r = today();
    const c = ok(applyNetwork(r.ttl, [
      { op: "addCabinet", ref: "rack", label: "10\" rack", form: "rack", size: 6 },
      { op: "mount", device: "$modem", cabinet: "$rack", position: 1, height: 2 },
    ], { homeId: H, refs: r.refs }));
    const bad = (op) => applyNetwork(c.ttl, [op], { homeId: H, refs: c.refs }).problems[0];
    expect(bad({ op: "mount", device: "$ccu", cabinet: "$rack", position: 2 })).toMatch(/already takes unit 2/);
    expect(bad({ op: "mount", device: "$ccu", cabinet: "$rack", position: 6, height: 2 })).toMatch(/don't fit/);
    expect(bad({ op: "setCabinet", cabinet: "$rack", size: 1 })).toMatch(/take it off first/);
    const n = readNetwork(ok(applyNetwork(c.ttl, [{ op: "mount", device: "$ccu", cabinet: "$rack", position: 3 }, { op: "removeCabinet", cabinet: "$rack" }], { homeId: H, refs: c.refs })).ttl);
    expect(n.cabinets).toEqual([]);
    expect(n.devices.some((d) => d.mount)).toBe(false);
  });
});

describe("findings", () => {
  it("are what the modem's page shows today", () => {
    const f = networkFindings(readNetwork(today().ttl));
    const codes = f.map((x) => `${x.level}:${x.code}`);
    // the devolo 2.4 has no fixed address yet, and no edge server is planned
    expect(codes).toContain("warning:notFixed");
    expect(f.find((x) => x.code === "notFixed").message).toMatch(/devolo 2.4/);
    expect(codes).toContain("info:edge");
    expect(codes.some((c) => c.startsWith("error"))).toBe(false);
  });

  it("catch duplicates, addresses outside the subnet, fixed ones in the DHCP range, too many reservations", () => {
    const r = today();
    const t = ok(applyNetwork(r.ttl, [
      { op: "setAddress", device: "$dish", ip: "192.168.1.2", addressing: "reserved" },
      { op: "setAddress", device: "$washer", ip: "192.168.2.19", mac: "ec:b5:fa:94:94:4c", addressing: "reserved" },
      { op: "setAddress", device: "$plc", ip: "192.168.1.20", addressing: "reserved" },
    ], { homeId: H, refs: r.refs })).ttl;
    const codes = networkFindings(readNetwork(t), { reservationLimit: 3 }).map((x) => x.code);
    expect(codes).toEqual(expect.arrayContaining(["duplicateIp", "duplicateMac", "outside", "inRange", "tooMany", "noMac"]));
  });
});

describe("suggested addresses", () => {
  it("keep what is right, reserve what sets its own address inside the range, fix the infrastructure in .2–.9 and the devices in .50–.79", () => {
    const r = today();
    const net = readNetwork(r.ttl);
    const { ops, left } = suggestAddresses(net);
    expect(left).toEqual([]);
    const by = Object.fromEntries(ops.map((o) => [net.devices.find((d) => d.iri === o.device).label, `${o.ip} ${o.addressing}`]));
    // the modem .1 (outside the range) and the Hue .15 (reserved) already are right: no op for them;
    // the CCU .2 and the devolo 1.4 .3 set their own address inside the range: reserved, same address
    expect(by).toEqual({
      "CCU3": "192.168.1.2 reserved",
      "devolo 1.4 Wohnzimmer": "192.168.1.3 reserved",
      "devolo 2.4 Cedrik": "192.168.1.4 reserved",
      // the washer keeps the address it has (.19), now reserved; the dishwasher had none: .50
      "Washer": "192.168.1.19 reserved",
      "Dishwasher": "192.168.1.50 reserved",
    });
    const after = readNetwork(ok(applyNetwork(r.ttl, ops, { homeId: H, refs: r.refs })).ttl);
    // only the devolo 2.4's MAC is missing: the modem needs it for the reservation
    const f = networkFindings(after).filter((x) => x.level !== "info");
    expect(f.map((x) => `${x.code} ${x.message.split(":")[0]}`)).toEqual(["noMac devolo 2.4 Cedrik"]);
    expect(reservations(after).map((x) => `${x.label} ${x.ip} ${x.mac ?? "-"}`)).toEqual([
      "CCU3 192.168.1.2 b8:27:eb:f0:47:37", "devolo 1.4 Wohnzimmer 192.168.1.3 f4:06:8d:b5:aa:bf",
      "devolo 2.4 Cedrik 192.168.1.4 -", "Hue bridge 192.168.1.15 ec:b5:fa:94:94:4c",
      "Washer 192.168.1.19 68:3a:48:5a:f8:27", "Dishwasher 192.168.1.50 48:26:4c:11:be:aa",
    ]);
  });

  it("need a subnet", () => {
    expect(suggestAddresses(readNetwork(home().ttl)).left[0]).toMatch(/subnet/);
  });
});

describe("the edge's scan", () => {
  it("keeps only addresses that are addresses, trimmed, at most 512", () => {
    const s = cleanScan({ at: "2026-12-13T10:00:00Z", devices: [
      { ip: "192.168.1.2", mac: "B8:27:EB:F0:47:37", vendor: "Raspberry Pi", hostname: "ccu3-webui", ports: [80, 443, "x", 70000], role: "ccu" },
      { ip: "not an ip", mac: "zz" }, { ip: "192.168.1.40", hostname: "x".repeat(500) },
    ] }, "edge:e-1");
    expect(s.by).toBe("edge:e-1");
    expect(s.devices).toHaveLength(2);
    expect(s.devices[0]).toEqual({ ip: "192.168.1.2", mac: "b8:27:eb:f0:47:37", vendor: "Raspberry Pi", hostname: "ccu3-webui", role: "ccu", ports: [80, 443] });
    expect(s.devices[1].hostname).toHaveLength(120);
    expect(() => cleanScan({ devices: "all" }, "edge:e-1")).toThrow(/devices is a list/);
    expect(() => cleanScan({ devices: Array(513).fill({ ip: "192.168.1.9" }) }, "edge:e-1")).toThrow(/At most 512/);
  });

  it("is set beside the configuration by MAC, else by address; the rest is not in it", () => {
    const net = readNetwork(today().ttl);
    const c = compare(net, cleanScan({ devices: [
      { ip: "192.168.1.2", mac: "b8:27:eb:f0:47:37" },     // CCU3: ok
      { ip: "192.168.1.21", mac: "68:3a:48:5a:f8:27" },    // washer: another address than recorded
      { ip: "192.168.1.1", mac: "aa:bb:cc:dd:ee:01" },     // modem, recorded without a MAC
      { ip: "192.168.1.33", mac: "aa:bb:cc:dd:ee:ff", hostname: "someones-phone" },
    ] }, "edge:e-1"));
    const by = Object.fromEntries(c.devices.map((d) => [net.devices.find((x) => x.iri === d.iri).label, d.status]));
    expect(by).toMatchObject({ CCU3: "ok", Washer: "otherIp", "Orange modem": "newMac", "Hue bridge": "notSeen" });
    expect(c.unknown.map((d) => d.hostname)).toEqual(["someones-phone"]);
    expect(compare(net, null)).toBeNull();
  });
});
