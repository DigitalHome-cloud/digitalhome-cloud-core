import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { generated, practice } from "../../scripts/practice.mjs";
import { PRACTICE } from "../../amplify/functions/board-shared/practice.generated.ts";
import { applyBoards, layoutOps, practiceFindings, readBoards, templateOps } from "../../amplify/functions/board-shared/board.ts";
import { bom, offersOf } from "../../amplify/functions/board-shared/catalogue.ts";
import { packRefusal, packsOf } from "../../amplify/functions/board-shared/packs.ts";
import { articles, parse } from "../../amplify/functions/market-shared/articles.ts";
import { validateListing } from "../../amplify/functions/market-shared/validate.ts";

const read = (f) => fs.readFileSync(new URL(`../../${f}`, import.meta.url), "utf8");
const H = "h-example01";
const offers = ["hager", "schneider"].flatMap((s) => offersOf(s, articles(parse(read(`schema/market/seed/${s}.ttl`)))));
const byKey = (k) => offers.find((o) => `${o.seller}/${o.reference}` === k);
const SPACES = "@prefix dhc: <https://digitalhome.cloud/ontology#> .\n";
const ok = (r) => { expect(r.problems).toEqual([]); return r.ttl; };

describe("DHC's practice", () => {
  it("is carried by the Lambdas as schema/practice/practice.ttl says", () => {
    expect(read("amplify/functions/board-shared/practice.generated.ts")).toBe(generated());
    expect(PRACTICE.version).toMatch(/^\d{4}\.\d+$/);
    expect(PRACTICE.rules.map((r) => r.check).sort()).toEqual(["boardCircuits", "lightingSpread", "rcdCircuits", "spareModules", "surgeProtector"]);
  });

  it("names only seed articles, and only equivalents that are alike", () => {
    const p = practice();
    for (const k of p.preferred) expect(byKey(k), k).toBeTruthy();
    for (const [a, list] of Object.entries(p.equivalent)) for (const b of list) {
      const x = byKey(a), y = byKey(b);
      expect(x && y, `${a} ≡ ${b}`).toBeTruthy();
      expect(x.seller).not.toBe(y.seller);
      for (const f of ["cls", "rating", "poles", "curve", "sensitivity", "rcdType"]) expect(y[f], `${a} ≡ ${b}: ${f}`).toBe(x[f]);
    }
  });

  it("warns by its rules, with their numbers and its version", () => {
    const ttl = ok(applyBoards(SPACES, [
      { op: "addBoard", label: "Main board", rows: 1, modulesPerRow: 13, ref: "b" },
      { op: "addRcd", board: "$b", rating: 40, sensitivity: 30, type: "A", ref: "r1" },
      { op: "addRcd", board: "$b", rating: 40, sensitivity: 30, type: "A", ref: "r2" },
      ...Array.from({ length: 7 }, (_, i) => ({ op: "addCircuit", rcd: "$r1", label: `Lights ${i + 1}`, type: "lighting", rating: 10, section: 1.5 })),
    ], { homeId: H, country: "DE" }));
    const f = practiceFindings(readBoards(ttl), "de");
    expect(f.map((x) => x.rule).sort()).toEqual(["dhe:LightingSpread", "dhe:RcdCircuits", "dhe:SpareModules", "dhe:SurgeProtection"]);
    expect(f.every((x) => x.severity === "warning" && x.practice === PRACTICE.version)).toBe(true);
    expect(f.find((x) => x.rule === "dhe:RcdCircuits").message).toBe("7 Stromkreise liegen hinter FI-Schutzschalter; DHC begrenzt auf 6, damit eine Auslösung weniger vom Haus abschaltet.".replace("FI-Schutzschalter", readBoards(ttl).rcds[0].label));
    // a new version of the practice changes the numbers, not the code
    const relaxed = { ...PRACTICE, version: "2027.1", rules: PRACTICE.rules.map((r) => (r.check === "rcdCircuits" ? { ...r, params: { max: 8 } } : r)) };
    expect(practiceFindings(readBoards(ttl), "en", relaxed).map((x) => x.rule)).not.toContain("dhe:RcdCircuits");
    expect(practiceFindings(readBoards(ttl), "en", { ...PRACTICE, rules: [] })).toEqual([]);
  });

  it("takes DHC's preferred articles first, and an equivalent for one not sold in the country", () => {
    let ttl = ok(applyBoards(SPACES, templateOps(read("schema/templates/seed/din18015-2020.ttl"), "https://digitalhome.cloud/id/templates/din18015-2020/flat-aw1"), { homeId: H, country: "DE" }));
    ttl = ok(applyBoards(ttl, layoutOps(ttl), { homeId: H }));
    const b = readBoards(ttl);
    const m = bom(b, offers, "DE");
    const rcd = m.lines.find((l) => l.item === b.rcds[0].id);
    expect(rcd.article).toMatchObject({ seller: "hager", reference: "CDA240D" });
    expect(rcd.preferred).toBe(true);
    // the same without the practice: the first in order, not the preferred one
    expect(bom(b, offers, "DE", undefined, { equivalent: {}, preferred: [] }).lines.find((l) => l.item === b.rcds[0].id).preferred).toBeUndefined();

    // an FR article assigned in a German home: its German equivalent stands in
    const brk = b.circuits.find((c) => c.rating === 16 && c.phase === 1).breaker;
    const assigned = readBoards(ok(applyBoards(ttl, [{ op: "assignArticle", item: brk, seller: "hager", reference: "MFN716" }], { homeId: H })));
    const practice = { equivalent: { "hager/MFN716": ["hager/MCN116"] }, preferred: [] };
    const line = bom(assigned, offers, "DE", undefined, practice).lines.find((l) => l.item === brk);
    expect(line).toMatchObject({ article: { reference: "MCN116" }, equivalentOf: "hager/MFN716" });
    expect(bom(assigned, offers, "DE", undefined, { equivalent: {}, preferred: [] }).lines.find((l) => l.item === brk).problem).toMatch(/not sold in DE/);
  });
});

describe("template packs", () => {
  const seed = read("schema/market/seed/digitalhome-cloud.ttl");

  it("are articles of the platform seller that its shapes accept", async () => {
    expect(await validateListing(seed, "digitalhome-cloud")).toMatchObject({ ok: true, problems: [] });
    const packs = packsOf(seed);
    expect(packs.map((p) => [p.reference, p.countries, p.preferredSeller, p.practiceVersion, p.templates.length]))
      .toEqual([["pack-de-aw2", ["DE"], "hager", "2026.1", 2], ["pack-fr-electric-heating", ["FR"], "hager", "2026.1", 6]]);
    // another seller's graph offers no packs
    expect(packsOf(seed.replaceAll("/market/digitalhome-cloud/", "/market/hager/"))).toEqual([]);
  });

  it("are refused for anyone outside DHC Professional, and only for their templates", async () => {
    const packs = packsOf(seed);
    const aw2 = "https://digitalhome.cloud/id/templates/din18015-2020/house-aw2";
    expect(packRefusal(packs, aw2, ["dhc-standard"])).toMatch(/house-aw2 is in the template pack .* for DHC Professional/);
    expect(packRefusal(packs, aw2, ["dhc-professional"])).toBeNull();
    expect(packRefusal(packs, aw2, ["dhc-admins"])).toBeNull();
    expect(packRefusal(packs, "https://digitalhome.cloud/id/templates/din18015-2020/house-aw1", [])).toBeNull();
    // a pack with a price is refused: the shapes are closed
    const priced = seed.replace('dhp:reference "pack-de-aw2" ;', 'dhp:reference "pack-de-aw2" ; dhp:price 49.0 ;');
    expect((await validateListing(priced, "digitalhome-cloud")).ok).toBe(false);
  });
});
