import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { Parser, Store } from "n3";
import { RULES, applySpatial, choices, polygonArea, readSpatial, write } from "../../amplify/functions/spatial-shared/spatial.ts";
import { generated } from "../../scripts/spatial-rules.mjs";

// A home's spaces in its configuration graph (darkfactory ADR 0025). The home,
// its rooms and its circuit are invented.

const H = "h-example01";
const I = `https://digitalhome.cloud/instance/${H}`;
const TTL = `
@prefix dhc: <https://digitalhome.cloud/ontology#> .
@prefix dhp: <https://digitalhome.cloud/pro#> .
@prefix rec: <https://w3id.org/rec#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
<${I}/site/site-aaaaaaaa> a dhc:DigitalHome ; rdfs:label "Our home" ; rec:hasPart <${I}/building/building-bbbbbbbb> .
<${I}/building/building-bbbbbbbb> a dhc:DetachedHouse ; rdfs:label "House" ; rec:isPartOf <${I}/site/site-aaaaaaaa> .
<${I}/room/room-kitchen1> a rec:Room ; rdfs:label "Kitchen" ; dhp:level "Ground floor" .
<${I}/room/room-bedroom1> a rec:Room ; rdfs:label "Bedroom" ; dhp:level "First floor" .
<${I}/circuit/circuit-sockets1> a dhc:Circuit ; rdfs:label "Kitchen sockets" ; dhc:ratedCurrent 20 .
<${I}/point/point-socket01> a dhp:Point ; rdfs:label "Socket by the window" ; rec:locatedIn <${I}/room/room-kitchen1> .
`;
const triples = (ttl) => new Store(new Parser().parse(ttl));
const ok = (r) => { expect(r.problems).toEqual([]); return r.ttl; };

describe("spatial", () => {
  it("keeps the rules in step with the T-Box", () => {
    expect(fs.readFileSync(new URL("../../amplify/functions/spatial-shared/rules.generated.ts", import.meta.url), "utf8")).toBe(generated());
    expect(RULES.classes["https://digitalhome.cloud/ontology#Kitchen"].kind).toBe("room");
    expect(RULES.classes["https://w3id.org/rec#Level"].fields.map((f) => f.iri.split("#")[1])).toContain("levelNumber");
  });

  it("reads the tree, what is located where, and the pro edge's levels as a suggestion", () => {
    const t = readSpatial(TTL);
    expect(t.site.label).toBe("Our home");
    expect(t.site.children.map((c) => [c.label, c.kind])).toEqual([["House", "building"]]);
    expect(t.loose.map((r) => [r.label, r.proLevel])).toEqual([["Bedroom", "First floor"], ["Kitchen", "Ground floor"]]);
    expect(t.loose.find((r) => r.label === "Kitchen").located.map((l) => l.label)).toEqual(["Socket by the window"]);
    const s = t.suggestions[0];
    expect(s.ops.filter((o) => o.op === "add").map((o) => o.label)).toEqual(["First floor", "Ground floor"]);
    const after = readSpatial(ok(applySpatial(TTL, s.ops, { homeId: H })));
    expect(after.loose).toEqual([]);
    expect(after.site.children[0].children.map((l) => [l.label, l.children.map((r) => r.label)]))
      .toEqual([["First floor", ["Bedroom"]], ["Ground floor", ["Kitchen"]]]);
    expect(after.site.children[0].children[1].children[0].proLevel).toBeUndefined();
  });

  it("adds, sets, moves and draws, keeping every other triple", () => {
    const house = `${I}/building/building-bbbbbbbb`;
    const r = applySpatial(TTL, [
      { op: "add", parent: house, cls: "rec:Level", label: "Ground floor", fields: { "dhc:levelNumber": 0 }, ref: "eg" },
      { op: "add", parent: "$eg", cls: "dhc:Kitchen", label: "Kitchen 2", ref: "k" },
      { op: "geometry", iri: "$k", points: [[0, 0], [4, 0], [4, 3.5], [0, 3.5]] },
      { op: "add", parent: `${I}/site/site-aaaaaaaa`, cls: "dhc:Garden", label: "Garden", fields: { "dhc:fenced": true, "dhc:surfaceType": "lawn" } },
      { op: "move", iri: `${I}/room/room-kitchen1`, parent: "$eg" },
    ], { homeId: H });
    const ttl = ok(r);
    const before = triples(TTL), after = triples(ttl);
    for (const q of before.getQuads(`${I}/circuit/circuit-sockets1`, null, null, null)) expect(after.has(q)).toBe(true);
    for (const q of before.getQuads(`${I}/point/point-socket01`, null, null, null)) expect(after.has(q)).toBe(true);
    expect(r.refs.k).toMatch(new RegExp(`^${I}/room/room-[a-z0-9]{8}$`));
    const t = readSpatial(ttl);
    const eg = t.site.children.find((c) => c.kind === "building").children[0];
    expect(eg.fields["dhc:levelNumber"]).toBe(0);
    const k2 = eg.children.find((c) => c.label === "Kitchen 2");
    expect([k2.cls, k2.fields["dhc:floorAreaM2"], k2.plan.length]).toEqual(["dhc:Kitchen", 14, 4]);
    expect(t.site.children.find((c) => c.kind === "outdoor").fields).toEqual({ "dhc:fenced": true, "dhc:surfaceType": "lawn" });
    // both ways
    expect(after.countQuads(r.refs.eg, "https://w3id.org/rec#hasPart", r.refs.k, null)).toBe(1);
    expect(after.countQuads(r.refs.k, "https://w3id.org/rec#isPartOf", r.refs.eg, null)).toBe(1);
  });

  it("refuses what the rules do not allow, and changes nothing then", () => {
    const house = `${I}/building/building-bbbbbbbb`;
    const refused = (ops, why) => { const r = applySpatial(TTL, ops, { homeId: H }); expect(r.problems[0]).toMatch(why); expect(r.ttl).toBe(TTL); };
    refused([{ op: "add", parent: house, cls: "dhc:Kitchen", label: "K" }], /can't go in House .*takes level/);
    refused([{ op: "add", parent: house, cls: "rec:Hospital", label: "H" }], /not offered/);
    refused([{ op: "add", parent: house, cls: "rec:Level", label: "L", fields: { "dhc:fenced": true } }], /no field dhc:fenced/);
    refused([{ op: "add", parent: house, cls: "rec:Level", label: "L", fields: { "dhc:levelNumber": 1.5 } }], /whole number/);
    refused([{ op: "remove", iri: `${I}/room/room-kitchen1` }], /where Socket by the window are/);
    refused([{ op: "remove", iri: `${I}/site/site-aaaaaaaa` }], /Change 1: Our home still holds House/);
    refused([{ op: "retype", iri: house, cls: "dhc:Garden" }], /can become another building/);
    refused([{ op: "move", iri: `${I}/site/site-aaaaaaaa`, parent: house }], /can't go inside what it holds|can't go in/);
    refused([{ op: "add", cls: "dhc:DigitalHome", label: "Second" }], /already has its site/);
    refused([{ op: "geometry", iri: house, points: [[0, 0], [1, 1]] }], /3 to 64 points/);
  });

  it("removes an empty room, and offers what fits where", () => {
    const ttl = ok(applySpatial(TTL, [{ op: "remove", iri: `${I}/room/room-bedroom1` }], { homeId: H }));
    expect(readSpatial(ttl).loose.map((r) => r.label)).toEqual(["Kitchen"]);
    const t = readSpatial(TTL);
    expect(new Set(choices(t).map((c) => c.kind))).toEqual(new Set(["building", "outdoor"]));
    expect(new Set(choices(t, "building-bbbbbbbb").map((c) => c.kind))).toEqual(new Set(["level"]));
    expect(choices(readSpatial("")).map((c) => c.cls)).toEqual(["dhc:DigitalHome"]);
    expect(polygonArea([[0, 0], [2, 0], [2, 2], [0, 2]])).toBe(4);
  });

  it("places a device or point on the plan, only one that is in a space", () => {
    const socket = `${I}/point/point-socket01`;
    const placed = ok(applySpatial(TTL, [{ op: "place", iri: socket, at: [1.234, 2.5] }], { homeId: H }));
    const kitchen = (t) => {
      const all = []; const walk = (n) => { all.push(n); n.children.forEach(walk); };
      walk(t.site); t.loose.forEach(walk);
      return all.find((n) => n.id === "room-kitchen1");
    };
    expect(kitchen(readSpatial(placed)).located[0].at).toEqual([1.23, 2.5]);
    expect(kitchen(readSpatial(ok(applySpatial(placed, [{ op: "place", iri: socket, at: null }], { homeId: H })))).located[0].at).toBeUndefined();
    expect(applySpatial(TTL, [{ op: "place", iri: `${I}/point/nowhere`, at: [0, 0] }], { homeId: H }).problems[0]).toMatch(/in no space/);
    expect(applySpatial(TTL, [{ op: "place", iri: socket, at: [1] }], { homeId: H }).problems[0]).toMatch(/\[x, y\]/);
  });
  it("puts doors and windows in a room's walls, and takes them with the room", () => {
    const kitchen = `${I}/room/room-kitchen1`;
    const r = applySpatial(TTL, [
      { op: "addOpening", room: kitchen, cls: "rec:Door", at: [0, 1.5], ref: "d" },
      { op: "addOpening", room: kitchen, cls: "rec:Window", at: [2, 0], width: 1.6 },
    ], { homeId: H });
    const ttl = ok(r);
    const find = (t, id) => { const all = []; const walk = (n) => { all.push(n); n.children.forEach(walk); }; walk(t.site); t.loose.forEach(walk); return all.find((n) => n.id === id); };
    const k = find(readSpatial(ttl), "room-kitchen1");
    expect(k.openings.map((o) => [o.kind, o.width, o.at])).toEqual(expect.arrayContaining([["door", 0.9, [0, 1.5]], ["window", 1.6, [2, 0]]]));
    expect(k.located.map((l) => l.id)).toEqual(["point-socket01"]);     // openings are not devices
    const moved = ok(applySpatial(ttl, [{ op: "moveOpening", iri: r.refs.d, width: 1 }], { homeId: H }));
    expect(find(readSpatial(moved), "room-kitchen1").openings.find((o) => o.kind === "door").width).toBe(1);
    expect(applySpatial(ttl, [{ op: "addOpening", room: kitchen, cls: "rec:Wall", at: [0, 0] }], { homeId: H }).problems[0]).toMatch(/no opening/);
    expect(applySpatial(ttl, [{ op: "moveOpening", iri: r.refs.d, width: 9 }], { homeId: H }).problems[0]).toMatch(/0.3 to 6/);
    const gone = ok(applySpatial(ttl, [{ op: "removeOpening", iri: r.refs.d }], { homeId: H }));
    expect(find(readSpatial(gone), "room-kitchen1").openings).toHaveLength(1);
    expect(triples(gone).getQuads(r.refs.d, null, null, null)).toHaveLength(0);
  });
  it("holds several buildings and large outdoor areas with their zones", () => {
    const site = `${I}/site/site-aaaaaaaa`;
    const D = "https://digitalhome.cloud/ontology#";
    expect(RULES.under.outdoor).toEqual(["outdoor"]);
    expect(RULES.classes[D + "Greenhouse"]).toMatchObject({ kind: "building", group: D + "Outbuilding" });
    expect(RULES.classes[D + "PermacultureGarden"]).toMatchObject({ kind: "outdoor", group: D + "Garden" });
    expect(RULES.classes[D + "SwimmingPool"].fields.map((f) => f.iri.split("#")[1])).toEqual(expect.arrayContaining(["heated", "waterVolumeM3", "permacultureZone"]));
    const ttl = ok(applySpatial(TTL, [
      { op: "add", parent: site, cls: "dhc:Greenhouse", label: "Greenhouse", ref: "gh" },
      { op: "add", parent: site, cls: "dhc:PoolHouse", label: "Pool house" },
      { op: "add", parent: site, cls: "dhc:PermacultureGarden", label: "Food garden", ref: "pg" },
      { op: "geometry", iri: "$pg", points: [[0, 0], [60, 0], [60, 40], [0, 40]] },
      { op: "add", parent: "$pg", cls: "dhc:HerbSpiral", label: "Herb spiral", fields: { "dhc:permacultureZone": 1, "dhc:sunExposure": "full sun" } },
      { op: "add", parent: "$pg", cls: "dhc:Pond", label: "Pond", fields: { "dhc:waterVolumeM3": 12.5 }, ref: "pond" },
      { op: "add", parent: site, cls: "dhc:PoolArea", label: "Pool area", ref: "pa" },
      { op: "add", parent: "$pa", cls: "dhc:SwimmingPool", label: "Pool", fields: { "dhc:heated": true } },
    ], { homeId: H }));
    const t = readSpatial(ttl);
    expect(t.site.children.filter((c) => c.kind === "building").map((c) => c.label)).toEqual(expect.arrayContaining(["House", "Greenhouse", "Pool house"]));
    const garden = t.site.children.find((c) => c.label === "Food garden");
    expect(garden.fields["dhc:floorAreaM2"]).toBe(2400);
    expect(garden.children.map((c) => c.label).sort()).toEqual(["Herb spiral", "Pond"]);
    // a zone may move to another area, but an area never into its own zone; a building never into an area
    const pond = garden.children.find((c) => c.label === "Pond").iri;
    expect(applySpatial(ttl, [{ op: "move", iri: garden.iri, parent: pond }], { homeId: H }).problems[0]).toMatch(/inside what it holds/);
    const gh = t.site.children.find((c) => c.label === "Greenhouse").iri;
    expect(applySpatial(ttl, [{ op: "move", iri: gh, parent: garden.iri }], { homeId: H }).problems[0]).toMatch(/can't go in/);
    const pool = t.site.children.find((c) => c.label === "Pool area").iri;
    expect(readSpatial(ok(applySpatial(ttl, [{ op: "move", iri: pond, parent: pool }], { homeId: H }))).site.children
      .find((c) => c.label === "Pool area").children.map((c) => c.label).sort()).toEqual(["Pond", "Pool"]);
  });

  describe("zones", () => {
    const house = `${I}/building/building-bbbbbbbb`;
    const all = (ttl) => { const t = readSpatial(ttl), out = []; const walk = (n, p) => { out.push({ ...n, parent: p?.iri }); n.children.forEach((c) => walk(c, n)); }; walk(t.site); t.loose.forEach((n) => walk(n)); return out; };
    const base = applySpatial(TTL, [
      { op: "add", parent: house, cls: "rec:BasementLevel", label: "Basement", ref: "lvl" },
      { op: "add", parent: house, cls: "rec:Level", label: "Ground floor", ref: "eg" },
      { op: "add", parent: "$lvl", cls: "rec:Room", label: "Large basement", ref: "big" },
      { op: "add", parent: "$lvl", cls: "rec:Storage", label: "Store", ref: "store" },
      { op: "add", parent: "$big", cls: "rec:Zone", label: "Workshop corner", ref: "z" },
      { op: "geometry", iri: "$big", points: [[0, 0], [10, 0], [10, 8], [0, 8]] },
      { op: "geometry", iri: "$z", points: [[0, 0], [4, 0], [4, 3], [0, 3]] },
      { op: "add", parent: "$lvl", cls: "rec:Zone", label: "Heated part", ref: "wide" },
      { op: "span", iri: "$wide", rooms: ["$big", "$store"] },
      { op: "move", iri: `${I}/room/room-kitchen1`, parent: "$eg" },
    ], { homeId: H });
    const { lvl, big, store, z, wide, eg } = base.refs;
    const at = (ttl, iri) => all(ttl).find((n) => n.iri === iri);
    const run = (ttl, ...ops) => applySpatial(ttl, ops, { homeId: H });

    it("go in a room, or on a level where they span its rooms, and leave the rooms on their level", () => {
      const ttl = ok(base);
      expect([at(ttl, z).kind, at(ttl, z).parent, at(ttl, z).fields["dhc:floorAreaM2"]]).toEqual(["zone", big, 12]);
      expect(at(ttl, wide).parent).toBe(lvl);
      expect(new Set(at(ttl, wide).spans)).toEqual(new Set([big, store]));
      expect([at(ttl, big).parent, at(ttl, store).parent]).toEqual([lvl, lvl]);
      expect(at(ttl, big).fields["dhc:floorAreaM2"]).toBe(80);
      expect(choices(readSpatial(ttl), big).map((c) => c.cls)).toEqual(["rec:Zone"]);
      expect(choices(readSpatial(ttl), z)).toEqual([]);
    });

    it("are refused where they do not belong", () => {
      const ttl = ok(base);
      const why = (...ops) => run(ttl, ...ops).problems[0];
      expect(why({ op: "add", parent: house, cls: "rec:Zone", label: "Z" })).toMatch(/can't go in House/);
      expect(why({ op: "add", parent: z, cls: "rec:Zone", label: "Z" })).toMatch(/can't go in Workshop corner/);
      expect(why({ op: "span", iri: z, rooms: [big] })).toMatch(/Move it to the level first/);
      expect(why({ op: "span", iri: big, rooms: [store] })).toMatch(/only a zone spans rooms/);
      expect(why({ op: "span", iri: wide, rooms: [`${I}/room/room-kitchen1`] })).toMatch(/no room on Basement/);
      expect(why({ op: "remove", iri: big })).toMatch(/still holds Workshop corner/);
      expect(why({ op: "addOpening", room: z, cls: "rec:Door", at: [0, 1] })).toMatch(/is a zone; doors and windows/);
      expect(why({ op: "retype", iri: store, cls: "rec:Zone" })).toMatch(/can become another room/);
    });

    it("lose a room that is removed or leaves the level, and their span when they move into a room", () => {
      const ttl = ok(base);
      expect(at(ok(run(ttl, { op: "remove", iri: store })), wide).spans).toEqual([big]);
      expect(at(ok(run(ttl, { op: "move", iri: store, parent: eg })), wide).spans).toEqual([big]);
      expect(at(ok(run(ttl, { op: "move", iri: wide, parent: store })), wide).spans).toBeUndefined();
      expect(at(ok(run(ttl, { op: "span", iri: wide, rooms: [] })), wide).spans).toBeUndefined();
      expect(ok(run(ttl, { op: "remove", iri: wide }))).not.toContain(wide.split("/").at(-1));
    });

    it("become rooms of their level, keeping their identity, outline and devices", () => {
      const lamp = `${I}/point/point-lamp0001`;
      const ttl = `${ok(base)}\n<${lamp}> a <https://digitalhome.cloud/pro#Point> ; <http://www.w3.org/2000/01/rdf-schema#label> "Bench lamp" ; <https://w3id.org/rec#locatedIn> <${z}> .\n`;
      const after = ok(run(ttl, { op: "retype", iri: z, cls: "rec:Workshop" }, { op: "span", iri: wide, rooms: [big, z] }, { op: "addOpening", room: z, cls: "rec:Door", at: [4, 1] }));
      const room = at(after, z);
      expect([room.kind, room.cls, room.label, room.parent, room.plan.length]).toEqual(["room", "rec:Workshop", "Workshop corner", lvl, 4]);
      expect(room.located.map((l) => l.label)).toEqual(["Bench lamp"]);
      expect(at(after, big).children).toEqual([]);
      const wideRoom = at(ok(run(ttl, { op: "retype", iri: wide, cls: "rec:Room" })), wide);
      expect([wideRoom.kind, wideRoom.parent, wideRoom.spans]).toEqual(["room", lvl, undefined]);
    });
  });

  it("starts a home from nothing", () => {
    const r = applySpatial("", [
      { op: "add", cls: "dhc:DigitalHome", label: "Home", ref: "s" },
      { op: "add", parent: "$s", cls: "dhc:RowHouse", label: "House", ref: "b" },
      { op: "add", parent: "$b", cls: "rec:Level", label: "EG", ref: "l" },
      { op: "add", parent: "$l", cls: "rec:LivingRoom", label: "Living" },
    ], { homeId: H });
    const t = readSpatial(ok(r));
    expect(t.site.children[0].children[0].children[0].cls).toBe("rec:LivingRoom");
  });
});

describe("a space's number, <floor>.<running number>", () => {
  const house = `${I}/building/building-bbbbbbbb`, site = `${I}/site/site-aaaaaaaa`;
  const flat = (ttl) => {
    const out = {}, t = readSpatial(ttl);
    const walk = (n) => { if (n.code) out[n.code] = n.label; n.children.forEach(walk); };
    [t.site, ...t.loose].forEach((n) => n && walk(n));
    return out;
  };
  const find = (ttl, label) => { let hit; const walk = (n) => { if (n.label === label) hit = n; n.children.forEach(walk); }; const t = readSpatial(ttl); [t.site, ...t.loose].forEach((n) => n && walk(n)); return hit; };
  const change = (ttl, ...ops) => ok(applySpatial(ttl, ops, { homeId: H }));
  const home = () => change(TTL,
    { op: "add", parent: house, cls: "rec:Level", label: "Ground", fields: { "dhc:levelNumber": 0 }, ref: "g" },
    { op: "add", parent: house, cls: "rec:BasementLevel", label: "Basement", ref: "b" },
    { op: "add", parent: house, cls: "rec:RoofLevel", label: "Attic", ref: "r" },
    { op: "add", parent: "$g", cls: "rec:LivingRoom", label: "0.3 Salon" },
    { op: "add", parent: "$g", cls: "rec:Hallway", label: "Hall" },
    { op: "add", parent: "$b", cls: "rec:Room", label: "Cellar", ref: "c" },
    { op: "add", parent: "$b", cls: "rec:Storage", label: "Apples" },
    { op: "add", parent: "$c", cls: "rec:Zone", label: "Workshop" },
    { op: "add", parent: "$r", cls: "rec:Room", label: "Loft" },
    { op: "add", parent: site, cls: "dhc:OutdoorArea", label: "0.1 Terrace" },
  );

  it("is the one the name starts with, else the next on its floor; outside is floor 0", () => {
    expect(flat(home())).toEqual({ "0.1": "Terrace", "0.3": "Salon", "0.4": "Hall", "-1.1": "Apples", "-1.2": "Cellar", "-1.3": "Workshop", "1.1": "Loft" });
    // no level, no number
    expect(readSpatial(home()).loose.every((n) => n.code === undefined)).toBe(true);
    expect(find(home(), "House").code).toBeUndefined();
  });

  it("is the same before it is written as after, and stays when things change around it", () => {
    const ttl = home();
    const g = triples(ttl);
    g.removeQuads(g.getQuads(null, "http://purl.org/dc/terms/identifier", null, null));
    const plain = write(g);
    expect(plain).not.toMatch(/dct:identifier/);
    expect(flat(plain)).toEqual(flat(ttl));
    const more = change(plain, { op: "add", parent: find(plain, "Ground").iri, cls: "dhc:Kitchen", label: "A kitchen" }, { op: "rename", iri: find(plain, "Salon").iri, label: "Lounge" });
    expect(flat(more)).toMatchObject({ "0.3": "Lounge", "0.4": "Hall", "0.5": "A kitchen" });
  });

  it("follows a space to another floor, and a floor that gets another number", () => {
    const ttl = home();
    const moved = change(ttl, { op: "move", iri: find(ttl, "Salon").iri, parent: find(ttl, "Attic").iri });
    expect(flat(moved)).toMatchObject({ "0.1": "Terrace", "0.4": "Hall", "1.1": "Loft", "1.2": "Salon" });
    const up = change(ttl, { op: "set", iri: find(ttl, "Attic").iri, fields: { "dhc:levelNumber": 2 } });
    expect(flat(up)).toMatchObject({ "2.1": "Loft" });
    expect(flat(up)["1.1"]).toBeUndefined();
  });

  it("can be changed on its floor; the space that had it swaps", () => {
    const ttl = home(), salon = find(ttl, "Salon").iri;
    expect(flat(change(ttl, { op: "number", iri: salon, code: "0.1" }))).toMatchObject({ "0.1": "Salon", "0.3": "Terrace" });
    expect(flat(change(ttl, { op: "number", iri: salon, code: "0.12" }))).toMatchObject({ "0.12": "Salon" });
    for (const code of ["1.3", "0.03", "x", ""]) expect(applySpatial(ttl, [{ op: "number", iri: salon, code }], { homeId: H }).problems[0]).toMatch(/A number on this floor is 0\./);
    expect(applySpatial(ttl, [{ op: "number", iri: house, code: "0.9" }], { homeId: H }).problems[0]).toMatch(/has no number/);
  });

  it("gives one of two spaces with the same number another", () => {
    const ttl = home(), hall = find(ttl, "Hall").iri;
    const twice = `${ttl}\n<${hall}> <http://purl.org/dc/terms/identifier> "0.3" .`.replace('dct:identifier "0.4"', 'dct:identifier "0.3"');
    expect(Object.keys(flat(twice)).filter((c) => c.startsWith("0."))).toHaveLength(3);
  });
});
