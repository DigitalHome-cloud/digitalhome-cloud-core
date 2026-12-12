// The electrical catalogue (darkfactory ADR 0026, phase 1): the vendor-agnostic
// vocabulary in the T-Box, one T-Box per vendor under schema/vendors/, the
// market shapes generated from both, and the Schneider and Hager seeds.
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import N3 from "n3";
import { readTtl, repoRoot } from "../_helpers/loadGraph.js";
import { catalogue, generated, vendorFiles } from "../../scripts/catalogue-shapes.mjs";
import { validateListing } from "../../amplify/functions/market-shared/validate.ts";

const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const RDFS = "http://www.w3.org/2000/01/rdf-schema#";
const OWL = "http://www.w3.org/2002/07/owl#";
const DHC = "https://digitalhome.cloud/ontology#";
const DHP = "https://digitalhome.cloud/pro#";
const VENDOR = "https://digitalhome.cloud/vendor/";
const parse = (rel) => new N3.Parser().parse(readTtl(rel));
const core = new N3.Store(parse("schema/tbox/dhc-core.ttl"));
const meta = new N3.Store(parse("schema/tbox/dhc-app-metadata.ttl"));
const market = new N3.Store(parse("schema/market/market.ttl"));
const SELLERS = vendorFiles().map((f) => f.replace(/\.ttl$/, ""));
const vendor = Object.fromEntries(SELLERS.map((s) => [s, new N3.Store(parse(`schema/vendors/${s}.ttl`))]));
const allVendors = new N3.Store(Object.values(vendor).flatMap((s) => [...s]));

const VOCABULARY = [
  "MiniatureCircuitBreaker", "IsolatorSwitch", "Enclosure", "CombBusbar", "TerminalBlock", "Feeder",
  "MeterCabinet", "MeterCabinetField", "MeterField", "ApzField", "UpperConnectionArea", "DistributionField",
  "ProductRange", "MountingSystem", "Country", "CertificationMark",
  "Country_DE", "Country_FR", "Country_BE", "Mark_VDE", "Mark_NF", "Mark_CEBEC",
  "countryCode", "markCountry", "availableIn", "certificationMark", "inRange", "mountsOn",
  "moduleWidth", "poles", "tripCurve", "breakingCapacityKA", "rows", "modulesPerRow",
];
const langs = (store, s) => store.getObjects(s, RDFS + "label", null).map((o) => o.language);

describe("catalogue: the vendor-agnostic vocabulary", () => {
  for (const name of VOCABULARY) {
    it(`dhc:${name} is in dhc-core.ttl (@en) and dhc-app-metadata.ttl (@de, @fr, designView)`, () => {
      const s = DHC + name;
      expect(core.getQuads(s, RDF + "type", null, null).length, "declared in dhc-core.ttl").toBeGreaterThan(0);
      expect(langs(core, s)).toContain("en");
      expect(langs(meta, s)).toEqual(expect.arrayContaining(["de", "fr"]));
      expect(meta.getObjects(s, DHC + "designView", null).map((o) => o.value)).toEqual(["electrical"]);
    });
  }
  it("knows Germany, France and Belgium by their ISO codes, and each mark's country", () => {
    const code = (c) => core.getObjects(DHC + c, DHC + "countryCode", null)[0]?.value;
    expect([code("Country_DE"), code("Country_FR"), code("Country_BE")]).toEqual(["DE", "FR", "BE"]);
    const of = (m) => core.getObjects(DHC + m, DHC + "markCountry", null)[0]?.value;
    expect([of("Mark_VDE"), of("Mark_NF"), of("Mark_CEBEC")]).toEqual([DHC + "Country_DE", DHC + "Country_FR", DHC + "Country_BE"]);
  });
  it("makes an RCBO both an RCD and a circuit breaker", () => {
    const sup = core.getObjects(DHC + "RCBO", RDFS + "subClassOf", null).map((o) => o.value);
    expect(sup).toEqual(expect.arrayContaining([DHC + "RCD", DHC + "MiniatureCircuitBreaker"]));
  });
  it("lets an article carry only T-Box properties (market.ttl)", () => {
    const listed = market.getObjects(DHP + "Article", DHP + "articleProperty", null).map((o) => o.value);
    expect(listed.length).toBeGreaterThan(10);
    for (const p of listed) expect(core.getQuads(p, RDF + "type", null, null).length, p).toBeGreaterThan(0);
  });
});

describe("catalogue: one T-Box per vendor", () => {
  it("has Schneider, Hager, Legrand, ABB and Siemens", () => {
    expect(SELLERS).toEqual(["abb", "hager", "legrand", "schneider", "siemens"]);
  });
  for (const seller of ["abb", "hager", "legrand", "schneider", "siemens"]) {
    describe(seller, () => {
      const g = vendor[seller];
      const ns = `${VENDOR}${seller}#`;
      const families = g.getSubjects(RDF + "type", OWL + "Class", null).map((t) => t.value);
      const ranges = g.getSubjects(RDF + "type", DHC + "ProductRange", null).map((t) => t.value);

      it("is marked UNVERIFIED and names only its own namespace", () => {
        const onto = `${VENDOR}${seller}`;
        expect(g.getObjects(onto, "http://purl.org/dc/terms/description", null)[0]?.value).toMatch(/^UNVERIFIED/);
        const subjects = new Set(g.getSubjects(null, null, null).map((t) => t.value));
        for (const s of subjects) if (s !== onto) expect(s.startsWith(ns), s).toBe(true);
      });
      it("declares families as subclasses of the vendor-agnostic classes", () => {
        expect(families.length).toBeGreaterThan(0);
        for (const f of families) {
          const sup = g.getObjects(f, RDFS + "subClassOf", null).map((o) => o.value);
          expect(sup.length, `${f} has no superclass`).toBe(1);
          expect(sup[0].startsWith(DHC), `${f} ⊑ ${sup[0]}`).toBe(true);
          expect(core.getQuads(sup[0], RDF + "type", OWL + "Class", null).length, `${sup[0]} is not a T-Box class`).toBe(1);
          expect(langs(g, f).sort()).toEqual(["de", "en", "fr"]);
        }
      });
      it("puts every family in one of its ranges", () => {
        for (const f of families) {
          const r = g.getObjects(f, DHC + "inRange", null).map((o) => o.value);
          expect(r.length, `${f} names no range`).toBe(1);
          expect(ranges, f).toContain(r[0]);
        }
      });
      it("states each range's countries, marks and mounting system with known individuals", () => {
        expect(ranges.length).toBeGreaterThan(0);
        for (const r of ranges) {
          const countries = g.getObjects(r, DHC + "availableIn", null).map((o) => o.value);
          expect(countries.length, `${r} is sold nowhere`).toBeGreaterThan(0);
          for (const c of countries) expect(core.getQuads(c, RDF + "type", DHC + "Country", null).length, c).toBe(1);
          for (const m of g.getObjects(r, DHC + "certificationMark", null))
            expect(core.getQuads(m, RDF + "type", DHC + "CertificationMark", null).length, m.value).toBe(1);
          const sys = g.getObjects(r, DHC + "mountsOn", null).map((o) => o.value);
          expect(sys.length, `${r} has no mounting system`).toBe(1);
          expect(allVendors.getQuads(sys[0], RDF + "type", DHC + "MountingSystem", null).length, sys[0]).toBe(1);
        }
      });
    });
  }
});

describe("catalogue: the market shapes are generated", () => {
  it("market.shapes.ttl is in step with the T-Box, market.ttl and schema/vendors (run scripts/catalogue-shapes.mjs)", () => {
    const file = readTtl("schema/market/market.shapes.ttl");
    expect(generated(file)).toBe(file);
  });
  it("lists every vendor family, and nothing that is not one", () => {
    const { families } = catalogue();
    const all = Object.values(vendor).flatMap((g) => g.getSubjects(RDF + "type", OWL + "Class", null).map((t) => t.value));
    expect(families.sort()).toEqual(all.sort());
  });
});

// ── the seeds ──────────────────────────────────────────────────────────────

const SEEDS = ["schneider", "hager"];
const seed = Object.fromEntries(SEEDS.map((s) => [s, readTtl(`schema/market/seed/${s}.ttl`)]));
const rangeOf = (type) => allVendors.getObjects(type, DHC + "inRange", null)[0]?.value;
const countriesOf = (store, s) => store.getObjects(s, DHC + "availableIn", null).map((o) => o.value).sort();

/** Where an article is sold: its own dhc:availableIn, else its family's range's. */
function articleCountries(store, a) {
  const own = countriesOf(store, a);
  if (own.length) return own;
  const fam = store.getObjects(a, RDF + "type", null).map((o) => o.value).find((t) => t.startsWith(VENDOR));
  return fam ? countriesOf(allVendors, rangeOf(fam)) : [];
}

describe("catalogue: the Schneider and Hager seeds", () => {
  for (const seller of SEEDS) {
    describe(seller, () => {
      const store = new N3.Store(new N3.Parser().parse(seed[seller]));
      const articles = store.getSubjects(RDF + "type", DHP + "Article", null).map((t) => t.value);

      it("passes the marketplace's shapes as that seller's graph", async () => {
        const v = await validateListing(seed[seller], seller);
        expect(v.problems).toEqual([]);
        expect(v.ok).toBe(true);
        expect(v.articles).toBe(articles.length);
      });
      it("holds about 30 articles, each marked unverified", () => {
        expect(articles.length).toBeGreaterThanOrEqual(25);
        for (const a of articles) expect(store.getObjects(a, DHP + "status", null).map((o) => o.value), a).toEqual(["unverified"]);
      });
      it("types every article with exactly one family of the seller's own vendor T-Box", () => {
        for (const a of articles) {
          const fams = store.getObjects(a, RDF + "type", null).map((o) => o.value).filter((t) => t !== DHP + "Article");
          expect(fams.length, a).toBe(1);
          expect(fams[0].startsWith(`${VENDOR}${seller}#`), `${a}: ${fams[0]}`).toBe(true);
          expect(vendor[seller].getQuads(fams[0], RDF + "type", OWL + "Class", null).length, fams[0]).toBe(1);
        }
      });
      it("gives every article a country, and an article only narrows its range's", () => {
        for (const a of articles) {
          expect(articleCountries(store, a).length, `${a} is sold nowhere`).toBeGreaterThan(0);
          const own = countriesOf(store, a);
          if (!own.length) continue;
          const fam = store.getObjects(a, RDF + "type", null).map((o) => o.value).find((t) => t.startsWith(VENDOR));
          const range = countriesOf(allVendors, rangeOf(fam));
          for (const c of own) expect(range, `${a} widens its range with ${c}`).toContain(c);
        }
      });
      it("covers the board's basics: MCBs 10/16/20/32 A, RCDs 40/63 A type A and F, an RCBO, an SPD, enclosures of 1 to 4 rows, a comb", () => {
        const sup = (a) => {
          const fam = store.getObjects(a, RDF + "type", null).map((o) => o.value).find((t) => t.startsWith(VENDOR));
          return allVendors.getObjects(fam, RDFS + "subClassOf", null)[0]?.value.replace(DHC, "");
        };
        const num = (a, p) => Number(store.getObjects(a, DHC + p, null)[0]?.value);
        const str = (a, p) => store.getObjects(a, DHC + p, null)[0]?.value;
        const of = (cls) => articles.filter((a) => sup(a) === cls);
        expect(new Set(of("MiniatureCircuitBreaker").map((a) => num(a, "ratedCurrent")))).toEqual(new Set([10, 16, 20, 32]));
        const rcds = of("RCD");
        for (const [amps, type] of [[40, "A"], [63, "A"], [40, "F"]].filter(([, t]) => seller === "schneider" || t === "A"))
          expect(rcds.some((a) => num(a, "ratedCurrent") === amps && str(a, "rcdType") === type), `RCD ${amps} A type ${type}`).toBe(true);
        expect(of("RCBO").length).toBeGreaterThan(0);
        expect(of("SurgeProtector").length).toBeGreaterThan(0);
        expect(of("CombBusbar").length).toBeGreaterThan(0);
        expect([...new Set(of("Enclosure").map((a) => num(a, "rows")))]).toEqual(expect.arrayContaining([1, 2, 3, 4]));
      });
    });
  }

  it("keeps Hager's French articles out of Germany and the German ones out of France", () => {
    const store = new N3.Store(new N3.Parser().parse(seed.hager));
    const a = (ref) => `https://digitalhome.cloud/id/market/hager/${ref}`;
    expect(articleCountries(store, a("MFN716"))).toEqual([DHC + "Country_FR"]);
    expect(articleCountries(store, a("MCN116"))).toEqual([DHC + "Country_DE"]);
  });
});

describe("catalogue: the shapes refuse what a catalogue may not say", () => {
  const HEAD = `@prefix dhc: <https://digitalhome.cloud/ontology#> .
@prefix dhp: <https://digitalhome.cloud/pro#> .
@prefix hager: <https://digitalhome.cloud/vendor/hager#> .
@prefix a: <https://digitalhome.cloud/id/market/hager/> .
`;
  const MCB = `a:X1 a dhp:Article , hager:InstallationDE_MiniatureCircuitBreaker ; dhp:reference "X1" ;
  dhc:poles "1P" ; dhc:ratedCurrent 16.0 ; dhc:tripCurve "C" ; dhc:breakingCapacityKA 6.0 ; dhc:moduleWidth 1.0 ;
  dhc:availableIn dhc:Country_DE .
`;
  const problems = async (from, to) => (await validateListing(HEAD + MCB.replace(from, to), "hager")).problems.join(" ");

  it("accepts a well-formed catalogue article", async () => {
    expect(await problems("", "")).toBe("");
  });
  it("refuses a type that is no vendor family", async () => {
    expect(await problems("hager:InstallationDE_MiniatureCircuitBreaker", "<https://example.org/Toaster>")).toMatch(/family class/);
  });
  it("refuses values outside the vocabulary", async () => {
    expect(await problems('dhc:poles "1P"', 'dhc:poles "5P"')).toMatch(/poles/);
    expect(await problems('dhc:tripCurve "C"', 'dhc:tripCurve "K"')).toMatch(/trip curve/);
    expect(await problems("dhc:ratedCurrent 16.0", 'dhc:ratedCurrent "sixteen"')).toMatch(/rated current/);
    expect(await problems("dhc:availableIn dhc:Country_DE", "dhc:availableIn dhc:Country_GB")).toMatch(/available in/);
    expect(await problems('dhc:tripCurve "C"', 'dhc:tripCurve "C" ; dhc:tripCurve "B"')).toMatch(/trip curve/);
    expect(await problems(" .\n", ' ; dhp:status "maybe" .\n')).toMatch(/status/);
  });
  it("still refuses a T-Box property market.ttl does not list", async () => {
    expect(await problems(" .\n", " ; dhc:crossSection 2.5 .\n")).toMatch(/crossSection|closed|invalid/i);
  });
});

describe("catalogue: editing an article in the Portal keeps its catalogue facts", async () => {
  const { applyEdit, articles, parse: parseTtl, write } = await import("../../amplify/functions/market-shared/articles.ts");
  it("keeps the family type, the dhc: values and the status", async () => {
    const quads = parseTtl(seed.hager);
    const before = articles(quads).find((a) => a.reference === "MCN116");
    expect(before.status).toBe("unverified");
    const edit = applyEdit("hager", quads, "MCN116", before, { ...before, brand: "Hager SE" });
    expect(edit.status).toBe("ok");
    const ttl = await write(edit.quads);
    const v = await validateListing(ttl, "hager");
    expect(v.problems).toEqual([]);
    const store = new N3.Store(edit.quads);
    const s = "https://digitalhome.cloud/id/market/hager/MCN116";
    expect(store.getObjects(s, RDF + "type", null).map((o) => o.value)).toContain(`${VENDOR}hager#InstallationDE_MiniatureCircuitBreaker`);
    expect(store.getObjects(s, DHC + "tripCurve", null).map((o) => o.value)).toEqual(["C"]);
    expect(store.getObjects(s, DHP + "status", null).map((o) => o.value)).toEqual(["unverified"]);
    expect(store.getObjects(s, DHP + "brand", null).map((o) => o.value)).toEqual(["Hager SE"]);
  });
});

it("ships the seeds in the repo, not the vendor's own data (no EAN, image or datasheet)", () => {
  for (const s of SEEDS) expect(fs.readFileSync(`${repoRoot}/schema/market/seed/${s}.ttl`, "utf8")).not.toMatch(/dhp:(ean|image|datasheet)/);
});

describe("catalogue: an article stays within its family's range", async () => {
  const { FAMILIES, RANGES } = await import("../../amplify/functions/market-shared/market.generated.ts");
  const { ranges } = await import("../../scripts/catalogue-shapes.mjs");
  const { articles, parse: parseTtl } = await import("../../amplify/functions/market-shared/articles.ts");
  const HEAD = `@prefix dhc: <https://digitalhome.cloud/ontology#> .
@prefix dhp: <https://digitalhome.cloud/pro#> .
@prefix hager: <https://digitalhome.cloud/vendor/hager#> .
@prefix a: <https://digitalhome.cloud/id/market/hager/> .
`;
  const FR = `a:F1 a dhp:Article , hager:ResidentialFR_MiniatureCircuitBreaker ; dhp:reference "F1" ;
  dhc:poles "1P+N" ; dhc:ratedCurrent 16.0 ; dhc:tripCurve "C" ; dhc:moduleWidth 1.0 .
`;
  const problems = async (from, to) => (await validateListing(HEAD + FR.replace(from, to), "hager")).problems.join(" ");

  it("carries each family's range and each range's countries (run scripts/sync-market-shapes.mjs)", () => {
    const now = ranges();
    expect(FAMILIES).toEqual(now.families);
    expect(RANGES).toEqual(now.ranges);
    expect(FAMILIES[`${VENDOR}hager#ResidentialFR_MiniatureCircuitBreaker`]).toBe(`${VENDOR}hager#Range_ResidentialFR`);
  });
  it("accepts an article that keeps to its range, or narrows its countries", async () => {
    expect(await problems("", "")).toBe("");
    expect(await problems(" .\n", " ; dhc:availableIn dhc:Country_FR .\n")).toBe("");
  });
  it("refuses a country the range is not sold in", async () => {
    expect(await problems(" .\n", " ; dhc:availableIn dhc:Country_DE .\n")).toMatch(/Range_ResidentialFR is not sold in Country_DE \(only Country_FR\)/);
  });
  it("refuses two families, another range, and another mounting system", async () => {
    expect(await problems("hager:ResidentialFR_MiniatureCircuitBreaker", "hager:ResidentialFR_MiniatureCircuitBreaker , hager:InstallationDE_MiniatureCircuitBreaker"))
      .toMatch(/one vendor family at most/);
    expect(await problems(" .\n", " ; dhc:inRange hager:Range_InstallationDE .\n")).toMatch(/is in Range_ResidentialFR, not Range_InstallationDE/);
    expect(await problems(" .\n", " ; dhc:mountsOn hager:System_CombDE .\n")).toMatch(/mounts on System_CombFR, not System_CombDE/);
  });
  it("passes every seed article", async () => {
    for (const s of SEEDS) expect((await validateListing(fs.readFileSync(`${repoRoot}/schema/market/seed/${s}.ttl`, "utf8"), s)).problems).toEqual([]);
  });
  it("shows an article's catalogue facts in its JSON, read-only", () => {
    const [a] = articles(parseTtl(HEAD + FR));
    expect(a.catalogue).toEqual({ family: `${VENDOR}hager#ResidentialFR_MiniatureCircuitBreaker`,
      values: { moduleWidth: [1], poles: ["1P+N"], ratedCurrent: [16], tripCurve: ["C"] } });
  });
});
