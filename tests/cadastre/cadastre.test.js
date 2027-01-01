import { describe, expect, it } from "vitest";
import { Parser, Store } from "n3";
import { frameAt, importOps, search, simplify } from "../../amplify/functions/cadastre-shared/cadastre.ts";
import { find, middleOf, take } from "../../amplify/functions/configurations-shared/cadastre.ts";
import { applySpatial, polygonArea, readSpatial, toPlan } from "../../amplify/functions/spatial-shared/spatial.ts";

// The official cadastre on a home's site plan (darkfactory ADR 0035). The
// commune, its parcels and the home are invented; they lie in the sea.
const LON = -5, LAT = 46, F = frameAt(LON, LAT);
const at = (x, y) => [LON + x * F.perX, LAT + y * F.perY];
const ring = (x, y, w, h) => [at(x, y), at(x + w, y), at(x + w, y + h), at(x, y + h), at(x, y)];
const multi = (...r) => ({ type: "MultiPolygon", coordinates: r.map((x) => [x]) });
const PARCELS = [
  ["99999000AB0012", "0012", 1210, multi(ring(-20, -15, 40, 30))],
  ["99999000AB0013", "0013", 500, multi(ring(20, -15, 20, 25))],
].map(([idu, numero, contenance, geometry]) => ({ id: `parcelle.${numero}`, geometry, properties: { idu, numero, section: "AB", contenance, nom_com: "Ville-Exemple" } }));
const BUILDINGS = [
  { id: "batiment.1", geometry: multi(ring(-10, -5, 12, 8)), properties: { type: "Bâtiment en dur" } },
  { id: "batiment.2", geometry: multi(ring(25, 0, 4, 3)), properties: { type: "Construction légère" } },
];
const fake = (over = {}) => {
  const asked = [];
  const get = async (u) => {
    const q = new URL(u).searchParams;
    asked.push(u);
    if (u.includes("geocodage")) return over.address ?? { features: [{ geometry: { coordinates: [LON, LAT] }, properties: { label: "1 rue Exemple", score: 0.93, citycode: "99999", city: "Ville-Exemple" } }] };
    const cql = q.get("CQL_FILTER") ?? "", ids = q.get("FEATUREID");
    if (q.get("TYPENAMES").endsWith("batiment")) return { features: ids ? BUILDINGS.filter((b) => ids.split(",").includes(b.id)) : BUILDINGS };
    return { features: cql ? PARCELS.filter((p) => cql.includes(p.properties.idu) || cql.includes(`numero='${p.properties.numero}'`)) : PARCELS };
  };
  return { get, asked };
};
const H = "h-abcdefghjk", I = `https://digitalhome.cloud/instance/${H}`;
const HOME = `@prefix dhc: <https://digitalhome.cloud/ontology#> . @prefix rec: <https://w3id.org/rec#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
<${I}/site/site-a> a dhc:DigitalHome ; rdfs:label "Our home" ; rec:hasPart <${I}/building/building-b> .
<${I}/building/building-b> a dhc:DetachedHouse ; rdfs:label "House" ; rec:isPartOf <${I}/site/site-a> ; rec:hasPart <${I}/level/level-c> .
<${I}/level/level-c> a rec:Level ; rdfs:label "Ground" ; rec:isPartOf <${I}/building/building-b> .`;
const taken = async (pick, ttl = HOME) => applySpatial(ttl, await importOps(readSpatial(ttl), pick, "2027-01-01", fake().get), { homeId: H, official: true });

describe("the cadastre around an address", () => {
  it("gives parcels and buildings in metres, and the parcel at the address", async () => {
    const { get, asked } = fake();
    const f = await search({ address: "1 rue Exemple", kept: ["99999000AB0013"] }, get);
    expect(f.parcels.map((p) => [p.name, p.m2, p.here ?? false, p.kept ?? false])).toEqual([["AB 12", 1210, true, false], ["AB 13", 500, false, true]]);
    expect(f.parcels[0].outlines[0]).toEqual([[-20, -15], [20, -15], [20, 15], [-20, 15]]);
    expect(f.buildings.map((b) => [b.id, b.m2, b.parcel, b.light ?? false])).toEqual([["batiment.1", 96, "99999000AB0012", false], ["batiment.2", 12, "99999000AB0013", true]]);
    // south, west, north, east
    const box = new URL(asked[1]).searchParams.get("BBOX").split(",").slice(0, 4).map(Number);
    expect(box[0]).toBeLessThan(LAT); expect(box[1]).toBeLessThan(LON); expect(box[2]).toBeGreaterThan(LAT); expect(box[3]).toBeGreaterThan(LON);
    expect(asked.every((u) => u.startsWith("https://data.geopf.fr/"))).toBe(true);
  });
  it("says where the middle is, and looks around a point of the map without asking for an address", async () => {
    const { get, asked } = fake();
    expect((await search({ address: "1 rue Exemple" }, get)).place).toEqual({ label: "1 rue Exemple", score: 0.93, lon: LON, lat: LAT });
    asked.length = 0;
    const f = await search({ address: "1 rue Exemple", at: at(20, 0) }, get);
    expect(asked.some((u) => u.includes("geocodage"))).toBe(false);
    expect(f.parcels[1].outlines[0][0]).toEqual([0, -15]);
    expect(f.parcels.some((p) => p.here)).toBe(false);
    for (const bad of [[1], [NaN, 2], [0, 91]]) await expect(search({ address: "1 rue Exemple", at: bad }, get)).rejects.toThrow(/not a place/);
  });
  it("keeps the home's address in its own postcode, and asks without it when that finds nothing", async () => {
    const asked = [];
    const get = async (u) => { asked.push(new URL(u).searchParams); return u.includes("postcode") ? { features: [] } : fake().get(u); };
    expect((await search({ address: "1 rue Exemple", postcode: "99999" }, get)).parcels).toHaveLength(2);
    expect(asked.slice(0, 2).map((q) => q.get("postcode"))).toEqual(["99999", null]);
  });
  it("finds the middle of the home's own parcels", async () => {
    const t = readSpatial((await taken({ parcels: ["99999000AB0012"] })).ttl);
    const m = middleOf(t.parcels, t.frame);
    expect([m[0], m[1]].map((v) => Math.round(v * 1e5) / 1e5)).toEqual([LON, LAT]);
    expect(middleOf([], t.frame)).toBeUndefined();
  });
  it("looks around a parcel named by section and number, and takes nothing else into the query", async () => {
    const { get, asked } = fake();
    const f = await search({ address: "Ville-Exemple", parcel: "ab 13" }, get);
    expect(f.parcels.find((p) => p.here).name).toBe("AB 13");
    expect(f.parcels[1].outlines[0][0]).toEqual([-10, -12.5]);      // the parcel is the middle now
    expect(new URL(asked[1]).searchParams.get("CQL_FILTER")).toBe("code_insee='99999' AND section='AB' AND numero='0013'");
    await expect(search({ address: "Ville-Exemple", parcel: "AB 12' OR 1=1" }, get)).rejects.toThrow(/section and number/);
    await expect(search({ address: "Ville-Exemple", parcel: "AB 99" }, get)).rejects.toThrow(/no parcel AB 99/);
    await expect(search({ address: "Nowhere" }, fake({ address: { features: [] } }).get)).rejects.toThrow(/does not know this address/);
  });
  it("says when a commune has the same number under several prefixes, and takes the one named", async () => {
    const twin = (prefix, x) => ({ id: "p", geometry: multi(ring(x, 0, 10, 10)), properties: { idu: `99999${prefix}AB0012`, numero: "0012", section: "AB", contenance: 100 } });
    const asked = [];
    const get = async (u) => { asked.push(u); return u.includes("geocodage") ? fake().get(u) : { features: [twin("818", 900), twin("826", 20)] }; };
    const f = await search({ address: "Ville-Exemple", parcel: "AB 12" }, get);
    expect([f.parcels.find((p) => p.here).ref, f.prefixes]).toEqual(["99999826AB0012", ["826", "818"]]);
    await search({ address: "Ville-Exemple", parcel: "818 AB 12" }, get);
    expect(asked.some((u) => (new URL(u).searchParams.get("CQL_FILTER") ?? "").endsWith("com_abs='818'"))).toBe(true);
  });
  it("keeps the corners that matter", () => {
    expect(simplify([[0, 0], [5, 0.01], [10, 0], [10, 8], [0, 8], [0, 0]])).toEqual([[0, 0], [10, 0], [10, 8], [0, 8]]);
    const round = Array.from({ length: 300 }, (_, i) => [20 * Math.cos(i * Math.PI / 150), 20 * Math.sin(i * Math.PI / 150)]);
    const s = simplify(round);
    expect(s.length).toBeLessThanOrEqual(64);
    expect(polygonArea(s) / (Math.PI * 400)).toBeGreaterThan(0.98);
  });
});

describe("taking parcels and outlines over", () => {
  it("keeps the parcel in INSPIRE's and GeoSPARQL's terms, the plan's place in REC's, and the house on it", async () => {
    const r = await taken({ parcels: ["99999000AB0012"], buildings: [{ id: "batiment.1", building: `${I}/building/building-b` }, { id: "batiment.2", label: "Shed" }] });
    expect(r.problems).toEqual([]);
    const t = readSpatial(r.ttl);
    expect(t.parcels).toMatchObject([{ ref: "99999000AB0012", label: "AB 12", m2: 1210, on: "2027-01-01" }]);
    expect(t.parcels[0].outlines[0]).toEqual([[0, 0], [40, 0], [40, 30], [0, 30]]);       // north-west corner is [0, 0]
    const [house, shed] = t.site.children;
    expect([house.label, house.plan, house.fields["dhc:floorAreaM2"]]).toEqual(["House", [[10, 10], [22, 10], [22, 18], [10, 18]], 96]);
    expect([shed.label, shed.cls, shed.plan[0]]).toEqual(["Shed", "dhc:Outbuilding", [45, 15]]);
    expect(house.children.map((l) => l.label)).toEqual(["Ground"]);
    const g = new Store(new Parser().parse(r.ttl));
    const cp = "http://inspire.ec.europa.eu/ont/cp#CadastralParcel";
    expect(g.countQuads(null, null, cp, null)).toBe(1);
    expect(JSON.parse(g.getObjects(null, "http://www.opengis.net/ont/geosparql#asGeoJSON", null)[0].value)).toEqual(PARCELS[0].geometry);
    expect([...new Set(g.getQuads(null, null, null, null).map((q) => q.predicate.value))].filter((p) => p.startsWith("https://digitalhome.cloud/ontology#")).sort())
      .toEqual(["https://digitalhome.cloud/ontology#floorAreaM2", "https://digitalhome.cloud/ontology#planGeometry"]);
  });
  it("puts what is taken later in the same place, replaces a parcel taken again, and takes one off", async () => {
    const one = await taken({ parcels: ["99999000AB0012"] });
    const two = await taken({ parcels: ["99999000AB0013", "99999000AB0012"] }, one.ttl);
    const t = readSpatial(two.ttl);
    expect(t.parcels.map((p) => [p.label, p.outlines[0][0]])).toEqual([["AB 12", [0, 0]], ["AB 13", [40, 0]]]);
    expect(t.frame).toEqual(readSpatial(one.ttl).frame);
    const off = applySpatial(two.ttl, [{ op: "removeParcel", iri: t.parcels[0].iri }], { homeId: H });
    expect(off.problems).toEqual([]);
    expect(readSpatial(off.ttl).parcels.map((p) => p.label)).toEqual(["AB 13"]);
    expect(off.ttl).not.toContain("AB0012");
  });
  it("takes no typed coordinates as a parcel, and refuses what it can't place", async () => {
    const ops = await importOps(readSpatial(HOME), { parcels: ["99999000AB0012"] }, "2027-01-01", fake().get);
    expect(applySpatial(HOME, ops, { homeId: H }).problems[0]).toMatch(/come from the cadastre/);
    const no = (pick, ttl = HOME) => expect(importOps(readSpatial(ttl), pick, "2027-01-01", fake().get)).rejects;
    await no({}).toThrow(/at least one/);
    await no({ parcels: ["99999000AB0099"] }).toThrow(/changed since the search/);
    await no({ parcels: ["x') OR (1=1"] }).toThrow(/from the search/);
    await no({ parcels: ["99999000AB0012"] }, "").toThrow(/Describe the home first/);
    await no({ buildings: [{ id: "batiment.1", building: `${I}/level/level-c` }] }).toThrow(/goes on a building/);
    await no({ buildings: [{ id: "batiment.1", building: "b" }, { id: "batiment.2", building: "b" }] }).toThrow(/one outline/);
  });
  it("is there for homes in France only", async () => {
    for (const f of [find, take]) await expect(f({ smartHomeId: "BE-0000-ABC1-01", homeId: H }, {}, "user:x")).rejects.toThrow(/France only/);
  });
  it("reads the plan's place both ways", () => expect(toPlan(F, at(12, 34)).map((v) => Math.round(v * 100) / 100)).toEqual([12, 34]));
});
