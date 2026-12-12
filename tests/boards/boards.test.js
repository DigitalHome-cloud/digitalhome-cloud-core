import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { Parser, Store } from "n3";
import { applyBoards, boardFindings, layoutOps, readBoards, templateOps } from "../../amplify/functions/board-shared/board.ts";
import { availableIn, bom, offersOf, search } from "../../amplify/functions/board-shared/catalogue.ts";
import { normFindings } from "../../amplify/functions/templates-shared/validate.ts";
import { articles, parse } from "../../amplify/functions/market-shared/articles.ts";

const H = "h-example01";
const I = `https://digitalhome.cloud/instance/${H}`;
const SPACES = `
@prefix dhc: <https://digitalhome.cloud/ontology#> .
@prefix rec: <https://w3id.org/rec#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
<${I}/site/site-aaaaaaaa> a dhc:DigitalHome ; rdfs:label "Our home" ; rec:hasPart <${I}/building/building-bbbbbbbb> .
<${I}/building/building-bbbbbbbb> a dhc:DetachedHouse ; rdfs:label "House" ; rec:isPartOf <${I}/site/site-aaaaaaaa> ; rec:hasPart <${I}/level/level-eg000000> .
<${I}/level/level-eg000000> a rec:Level ; rdfs:label "Ground floor" ; rec:isPartOf <${I}/building/building-bbbbbbbb> ; rec:hasPart <${I}/room/room-tech0000> .
<${I}/room/room-tech0000> a dhc:ElectricalTechnicalSpace ; rdfs:label "Technical room" ; rec:isPartOf <${I}/level/level-eg000000> .
`;
const quads = (ttl) => new Store(new Parser().parse(ttl));
const ok = (r) => { expect(r.problems).toEqual([]); return r.ttl; };
const seed = (f) => fs.readFileSync(new URL(`../../schema/${f}`, import.meta.url), "utf8");

describe("boards", () => {
  it("adds a board, an RCD and a circuit, keeping every spatial triple", () => {
    const ttl = ok(applyBoards(SPACES, [
      { op: "addBoard", label: "Main board", rows: 2, modulesPerRow: 13, room: "room-tech0000", ref: "b" },
      { op: "addRcd", board: "$b", rating: 40, sensitivity: 30, type: "A", ref: "r" },
      { op: "addCircuit", rcd: "$r", label: "Kitchen sockets", type: "socket", rating: 20, section: 2.5, ref: "c" },
      { op: "addDevice", board: "$b", kind: "surge_protector", label: "SPD" },
    ], { homeId: H, country: "FR" }));
    const before = quads(SPACES), after = quads(ttl);
    for (const q of before.getQuads(null, null, null, null)) expect(after.has(q)).toBe(true);
    const b = readBoards(ttl);
    expect(b.boards.map((x) => [x.label, x.room?.label, x.used])).toEqual([["Main board", "Technical room", 5]]);
    expect(b.circuits.map((c) => [c.label, c.type, c.rating, c.board])).toEqual([["Kitchen sockets", "socket", 20, b.boards[0].id]]);
    expect(b.rcds[0].circuits).toEqual([b.circuits[0].id]);
    // a circuit's own breaker sits on its RCD's board; governed by the country's norm
    expect(after.getObjects(b.circuits[0].iri, "https://digitalhome.cloud/ontology#governedBy", null)[0].value).toMatch(/Norm_NFC15100$/);
    expect(boardFindings(ttl, "en", "FR").filter((f) => f.severity !== "info")).toEqual([]);
  });

  it("places items without overlap, refuses what does not fit, and lays out the rest", () => {
    const ttl = ok(applyBoards(SPACES, [
      { op: "addBoard", label: "Main board", rows: 1, modulesPerRow: 6, ref: "b" },
      { op: "addRcd", board: "$b", rating: 40, sensitivity: 30, type: "A", ref: "r" },
      { op: "addCircuit", rcd: "$r", label: "Lights", type: "lighting", rating: 10, section: 1.5, ref: "l" },
      { op: "addDevice", board: "$b", kind: "surge_protector", label: "SPD" },
      { op: "place", item: "$r", row: 1, slot: 1 },
    ], { homeId: H }));
    const b = readBoards(ttl);
    const rcd = b.rcds[0].id, light = b.circuits[0].id;
    expect(applyBoards(ttl, [{ op: "place", item: light, row: 1, slot: 2 }], { homeId: H }).problems[0]).toMatch(/taken by RCD/);
    expect(applyBoards(ttl, [{ op: "place", item: rcd, row: 1, slot: 6 }], { homeId: H }).problems[0]).toMatch(/do not fit/);
    const laid = ok(applyBoards(ttl, layoutOps(ttl), { homeId: H }));
    expect(readBoards(laid).boards[0].items.map((i) => [i.kind, i.row, i.slot])).toEqual([["rcd", 1, 1], ["breaker", 1, 3], ["surge_protector", 1, 4]]);
    // one module of six free is under the reserve (a fifth)
    expect(boardFindings(laid, "en", "FR").map((f) => f.rule)).toContain("dhe:SpareModules");
    // a board may go in any space of the spatial rules, a kitchen as well
    const kitchen = ttl + `@prefix dhc: <https://digitalhome.cloud/ontology#> . @prefix rec: <https://w3id.org/rec#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\n<${I}/room/room-kitchen0> a dhc:Kitchen ; rdfs:label "Kitchen" ; rec:isPartOf <${I}/level/level-eg000000> .`;
    expect(readBoards(ok(applyBoards(kitchen, [{ op: "setBoard", board: b.boards[0].id, room: "room-kitchen0" }], { homeId: H }))).boards[0].room?.label).toBe("Kitchen");
    // a circuit below no RCD is refused unless it feeds a sub-board
    expect(applyBoards(ttl, [{ op: "addCircuit", board: b.boards[0].id, label: "Oven", type: "cooking", rating: 32, section: 6 }], { homeId: H }).problems[0]).toMatch(/needs an RCD/);
  });

  it("feeds a sub-board from a circuit of the board above, and keeps the two together", () => {
    const ttl = ok(applyBoards(SPACES, [
      { op: "addBoard", label: "Main board", rows: 3, modulesPerRow: 13, ref: "b" },
      { op: "addSubBoard", parent: "$b", label: "Upper floor", rows: 2, modulesPerRow: 12, feed: { rating: 35, section: 10, phase: 3 }, ref: "s" },
      { op: "addRcd", board: "$s", rating: 40, sensitivity: 30, type: "A", ref: "r" },
      { op: "addCircuit", rcd: "$r", label: "Bedroom sockets", type: "socket", rating: 16, section: 1.5 },
    ], { homeId: H, country: "DE" }));
    const b = readBoards(ttl);
    const [main, sub] = b.boards;
    expect([main.label, sub.label]).toEqual(["Main board", "Upper floor"]);
    const feed = b.circuits.find((c) => c.type === "sub_board_feed");
    expect(feed).toMatchObject({ board: main.id, feeds: sub.id, phase: 3, rating: 35 });
    expect(sub.fedBy).toEqual({ circuit: feed.id, from: main.id });
    expect(main.items.find((i) => i.circuit === feed.id)).toMatchObject({ kind: "breaker", modules: 3 });
    expect(boardFindings(ttl, "en", "DE").filter((f) => f.severity === "error")).toEqual([]);
    // the feed goes only with its board, and the board only once it is empty
    expect(applyBoards(ttl, [{ op: "remove", item: feed.id }], { homeId: H }).problems[0]).toMatch(/feeds Upper floor/);
    expect(applyBoards(ttl, [{ op: "remove", item: sub.id }], { homeId: H }).problems[0]).toMatch(/still holds/);
    // all or nothing: a refused change leaves the graph as it was
    const r = applyBoards(ttl, [{ op: "addRcd", board: main.id, rating: 63, type: "A" }, { op: "remove", item: sub.id }], { homeId: H });
    expect(r.problems[0]).toMatch(/^Change 2 \(remove\)/);
    expect(r.ttl).toBe(ttl);
  });

  it("builds a DIN 18015 template: main board, sub-board, meter cabinet, laid out and within the norm", async () => {
    const t = seed("templates/seed/din18015-2020.ttl");
    const ops = templateOps(t, "https://digitalhome.cloud/id/templates/din18015-2020/house-aw1", "de");
    let ttl = ok(applyBoards(SPACES, ops, { homeId: H, country: "DE" }));
    ttl = ok(applyBoards(ttl, layoutOps(ttl), { homeId: H }));
    const b = readBoards(ttl);
    expect(b.boards.map((x) => x.kind)).toEqual(["cabinet", "board", "board"]);
    expect(b.boards[0].fields.map((f) => f.kind)).toEqual(["upper_connection", "meter", "apz"]);
    expect(b.boards[2].fedBy?.from).toBe(b.boards[1].id);
    expect(b.circuits.every((c) => c.rcd || c.type === "sub_board_feed")).toBe(true);
    expect(b.boards.filter((x) => x.kind === "board").every((x) => x.items.every((i) => i.modules === 0 || i.row))).toBe(true);
    expect(await normFindings(ttl, "din18015-2020")).toEqual([]);
    // the same graph with an AC-type RCD breaks VDE 0100 (DIN 18015 builds on it)
    const ac = ttl.replace(/dhc:rcdType "A"/, 'dhc:rcdType "AC"');
    expect((await normFindings(ac, "din18015-2020")).map((f) => f.shape)).toContain("RCDTypeShape");
  });

  it("builds an NF C 15-100 template that meets its edition", async () => {
    const t = seed("templates/seed/nfc15100-2024.ttl");
    const t3 = "https://digitalhome.cloud/id/templates/nfc15100-2024/t3";
    // the GTL (the technical room) must hold the board
    const elsewhere = ok(applyBoards(SPACES, templateOps(t, t3, "fr"), { homeId: H, country: "FR" }));
    expect((await normFindings(elsewhere, "nfc15100-2024")).map((f) => [f.item, f.shape])).toEqual([["room-tech0000", "GTLShape"]]);
    const ttl = ok(applyBoards(SPACES, templateOps(t, t3, "fr", undefined, "room-tech0000"), { homeId: H, country: "FR" }));
    expect(readBoards(ttl).boards[0].room?.label).toBe("Technical room");
    expect(await normFindings(ttl, "nfc15100-2024")).toEqual([]);
  });

  it("offers only articles sold in the home's country, and makes a BOM from them", () => {
    const hager = offersOf("hager", articles(parse(seed("market/seed/hager.ttl"))));
    const schneider = offersOf("schneider", articles(parse(seed("market/seed/schneider.ttl"))));
    const offers = [...hager, ...schneider];
    const fr = offers.find((o) => o.reference === "MFN716");
    expect(fr).toMatchObject({ cls: "MiniatureCircuitBreaker", rating: 16, poles: "1P+N" });
    expect(availableIn(fr, "FR")).toBe(true);
    expect(availableIn(fr, "DE")).toBe(false);
    const de = search(offers, "DE", { cls: "MiniatureCircuitBreaker", rating: 16 });
    expect(de.length).toBeGreaterThan(0);
    expect(de.every((o) => availableIn(o, "DE"))).toBe(true);

    const t = seed("templates/seed/din18015-2020.ttl");
    let ttl = ok(applyBoards(SPACES, templateOps(t, "https://digitalhome.cloud/id/templates/din18015-2020/house-aw1"), { homeId: H, country: "DE" }));
    ttl = ok(applyBoards(ttl, layoutOps(ttl), { homeId: H }));
    const m = bom(readBoards(ttl), offers, "DE", ["hager"]);
    const found = m.lines.filter((l) => l.article);
    expect(found.length).toBeGreaterThan(10);
    expect(found.every((l) => l.article.seller === "hager" && availableIn(offers.find((o) => o.reference === l.article.reference), "DE"))).toBe(true);
    // an article assigned that the country does not sell is named as the problem
    const rcd = readBoards(ttl).rcds[0].id;
    const assigned = ok(applyBoards(ttl, [{ op: "assignArticle", item: rcd, seller: "hager", reference: "CDA749F" }], { homeId: H }));
    expect(bom(readBoards(assigned), offers, "DE").lines.find((l) => l.item === rcd).problem).toMatch(/not sold in DE/);
  });
});
