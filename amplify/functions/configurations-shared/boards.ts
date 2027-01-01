// A home's distribution boards (darkfactory ADR 0027), the same for the
// Portal and for claude.ai: the boards of a version or option with their
// findings, edits as ops into a planning option, the catalogue search and the
// bill of materials. The caller has already been allowed for the home; the
// country is the SmartHome ID's (DE-…, FR-…, BE-…).

import N3 from "n3";
import { store } from "./store";
import { graphOf } from "./api";
import { BadRequest, splitOptionId, versionId } from "./rules";
import {
  CIRCUIT_TYPES, DEVICES, FIELDS, NORMS, applyBoards, boardFindings, layoutOps, readBoards, templateOps,
  type Finding, type Op,
} from "../board-shared/board";
import { CLASSES, availableIn, bom, matches, needOf, needOfBoard, offersOf, search, type Need, type Offer } from "../board-shared/catalogue";
import { normFindings } from "../templates-shared/validate";
import { store as templates } from "../templates-shared/store";
import { listSellers, readGraph } from "../market-shared/store";
import { articles, parse } from "../market-shared/articles";
import { PACK_SELLER, packOf, packRefusal, packsOf, type Pack } from "../board-shared/packs";
import { DEVICE_OPS, applyDevices, isDeviceOp, readDevices, type DeviceOp } from "../device-shared/device";
import { FUNCTIONS } from "../capture-shared/functions.generated";
import { PRACTICE } from "../board-shared/practice.generated";

/** The boards and what is in the rooms: what the boards page, the circuit designer and claude.ai read. */
const view = (ttl: string) => ({ ...readBoards(ttl), devices: readDevices(ttl) });

type Args = Record<string, unknown>;
type Lang = "en" | "de" | "fr";
const langOf = (v: unknown): Lang => (v === "de" || v === "fr" ? v : "en");

export const countryOf = (smartHomeId: string | undefined) => String(smartHomeId ?? "").slice(0, 2).toUpperCase();
const editionFor = (country: string) => NORMS[country]?.edition;

/** What a board may hold, for the pickers and for claude.ai. */
export const BOARD_TYPES = {
  circuitTypes: Object.keys(CIRCUIT_TYPES),
  devices: Object.entries(DEVICES).map(([kind, d]) => ({ kind, modules: d.modules })),
  rcdTypes: ["AC", "A", "F", "B"], sensitivities: [10, 30, 100, 300, 500],
  meterCabinetFields: Object.keys(FIELDS),
  catalogueClasses: CLASSES,
  ops: ["addBoard", "addSubBoard", "addMeterCabinet", "setBoard", "addRcd", "setRcd", "addDevice", "addCircuit", "setCircuit",
    "moveCircuit", "place", "remove", "assignArticle", "fromTemplate", "layout", "addEndpoint", "moveEndpoint", "removeEndpoint", ...DEVICE_OPS],
  curves: ["B", "C", "D"],
  endpointKinds: ["socket", "light", "switch", "appliance", "outlet"],
  /** room → function → device: the three levels, with each device type's class, symbol and circuits. */
  functions: FUNCTIONS,
  /** DHC's house rules an editor keeps as it goes: at most this many circuits below one RCD. */
  rcdMaxCircuits: Number(PRACTICE.rules.find((r) => r.check === "rcdCircuits")?.params?.max ?? 8),
};

/** A template's pack (ADR 0028): its name, its preferred seller, and whether this person may build from it. */
const packFields = (packs: Pack[], template: string, groups: string[]) => {
  const p = packOf(packs, template);
  return p ? { pack: { reference: p.reference, label: p.label, preferredSeller: p.preferredSeller ?? null, practiceVersion: p.practiceVersion ?? null },
    locked: Boolean(packRefusal(packs, template, groups)) } : {};
};

/** The board templates of the home's edition (ADR 0017), to start a board from. */
export async function templatesFor(country: string, lang: Lang, groups: string[] = []) {
  const edition = editionFor(country);
  if (!edition) return { edition: null, templates: [] };
  const row = await templates().get(edition);
  if (!row) return { edition, templates: [] };
  const g = new N3.Store(new N3.Parser().parse(await templates().read(row)));
  const packs = await allPacks();
  const DHT = "https://digitalhome.cloud/templates#";
  const one = (s: string, p: string) => g.getObjects(s, p, null)[0]?.value;
  const tail = (iri: string) => iri.replace(/^.*[#/]/, "");
  const label = (s: string) => {
    const ls = g.getObjects(s, "http://www.w3.org/2000/01/rdf-schema#label", null) as N3.Literal[];
    return (ls.find((l) => l.language === lang) ?? ls.find((l) => l.language === "en") ?? ls[0])?.value ?? tail(s);
  };
  const list = g.getSubjects("http://www.w3.org/1999/02/22-rdf-syntax-ns#type", DHT + "BoardTemplate", null).map((t) => t.value)
    .sort((x, y) => Number(one(x, DHT + "position") ?? 0) - Number(one(y, DHT + "position") ?? 0))
    .map((t) => ({
      id: tail(t), iri: t, label: label(t), dwelling: one(t, DHT + "dwelling") ?? null,
      ...packFields(packs, t, groups),
      equipmentLevel: one(t, DHT + "equipmentLevel") ? tail(one(t, DHT + "equipmentLevel")!) : null,
      electricHeating: one(t, DHT + "electricHeating") === "true", verified: one(t, DHT + "verified") === "true",
      rows: Number(one(t, DHT + "rows") ?? 0), modulesPerRow: Number(one(t, DHT + "modulesPerRow") ?? 0),
      rcds: g.countQuads(t, DHT + "hasRCD", null, null), circuits: g.countQuads(t, DHT + "hasCircuit", null, null),
      subBoards: g.getObjects(t, DHT + "hasBoard", null).filter((b) => !g.has(N3.DataFactory.quad(b as N3.NamedNode, N3.DataFactory.namedNode("http://www.w3.org/1999/02/22-rdf-syntax-ns#type"), N3.DataFactory.namedNode("https://digitalhome.cloud/ontology#MeterCabinet")))).length,
      meterCabinet: g.getObjects(t, DHT + "hasBoard", null).some((b) => g.has(N3.DataFactory.quad(b as N3.NamedNode, N3.DataFactory.namedNode("http://www.w3.org/1999/02/22-rdf-syntax-ns#type"), N3.DataFactory.namedNode("https://digitalhome.cloud/ontology#MeterCabinet")))),
    }));
  return { edition, templates: list };
}

/** Every finding: the norm's shapes as errors, then the boards' own. */
export async function findings(ttl: string, country: string, lang: Lang): Promise<Finding[]> {
  const ed = editionFor(country);
  const norm = ed ? await normFindings(ttl, ed) : [];
  const names = new Map<string, string>();
  const b = readBoards(ttl);
  for (const x of [...b.boards, ...b.circuits, ...b.rcds]) names.set(x.id, x.label);
  return [
    ...norm.map((f) => ({ severity: "error" as const, rule: f.shape || "norm", item: f.item, label: names.get(f.item) ?? f.item, message: f.message })),
    ...boardFindings(ttl, lang, country),
  ];
}

/** The boards of a version or option (the live one when no id), with their findings. */
export async function boards(home: string, smartHomeId: string | undefined, a: Args, groups: string[] = []) {
  const g = await graphOf(home, a.id);
  const country = countryOf(smartHomeId);
  return {
    id: g.id, kind: g.kind, version: g.version, country, edition: editionFor(country) ?? null,
    ...view(g.ttl), findings: await findings(g.ttl, country, langOf(a.lang)),
    ...(a.types ? { types: { ...BOARD_TYPES, ...(await templatesFor(country, langOf(a.lang), groups)) } } : {}),
  };
}

/* ------------------------------------------------------------- the catalogue -- */

let cache: { at: number; offers: Offer[]; packs: Pack[] } | null = null;
/** Every seller's electrical articles as offers, kept a minute (a save elsewhere shows within it). */
export async function allOffers(): Promise<Offer[]> {
  return (await market()).offers;
}
/** The template packs the platform seller offers. */
export async function allPacks(): Promise<Pack[]> {
  return (await market()).packs;
}
async function market() {
  if (cache && Date.now() - cache.at < 60_000) return cache;
  const offers: Offer[] = [];
  let packs: Pack[] = [];
  for (const s of await listSellers()) {
    if (!s.version) continue;
    try {
      const ttl = await readGraph(s);
      offers.push(...offersOf(s.id, articles(parse(ttl))));
      if (s.id === PACK_SELLER) packs = packsOf(ttl);
    } catch { /* a seller whose graph can't be read offers nothing */ }
  }
  cache = { at: Date.now(), offers, packs };
  return cache;
}

const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : v === undefined || v === null || v === "" ? undefined : [String(v)]);
const num = (v: unknown) => (v === undefined || v === null || v === "" ? undefined : Number(v));

/** Articles of a class on offer in the home's country (or the country given). */
export async function catalogueSearch(smartHomeId: string | undefined, a: Args) {
  const country = String(a.country ?? countryOf(smartHomeId)).toUpperCase();
  const cls = String(a.cls ?? "").replace(/^dhc:/, "");
  if (!CLASSES.includes(cls)) throw new BadRequest(`cls is one of ${CLASSES.join(", ")}`);
  const need: Need = { cls, poles: list(a.poles), rating: num(a.rating), curve: a.curve ? String(a.curve) : undefined,
    sensitivity: num(a.sensitivity), rcdType: list(a.rcdType), rows: num(a.rows), modulesPerRow: num(a.modulesPerRow) };
  const sellers = list(a.sellers);
  const offers = (await allOffers()).filter((o) => !sellers || sellers.includes(o.seller));
  return { country, cls, articles: search(offers, country, need, Math.min(100, Number(a.limit) || 40)) };
}

/** A bill of materials for the boards of a version or option. */
export async function boardBom(home: string, smartHomeId: string | undefined, a: Args) {
  const g = await graphOf(home, a.id);
  const country = countryOf(smartHomeId);
  return { id: g.id, country, ...bom(readBoards(g.ttl), await allOffers(), country, list(a.sellers)) };
}

/* --------------------------------------------------------------- changes -- */

/** What changeBoards and the scenarios take. */
export type BoardChange = Op | DeviceOp | { op: "fromTemplate"; template: string; edition?: string; board?: string; room?: string } | { op: "layout"; boards?: string[] };

const templateIriOf = (country: string) => (op: { template: string; edition?: string }) => {
  const edition = String(op.edition ?? editionFor(country) ?? "");
  return /^https?:/.test(op.template) ? op.template : `https://digitalhome.cloud/id/templates/${edition}/${op.template}`;
};

/** A pack's templates are for its group (ADR 0028): refused before anything is made. */
export async function checkTemplates(ops: BoardChange[], country: string, groups: string[]) {
  if (!ops.some((o) => o?.op === "fromTemplate")) return;
  const packs = await allPacks();
  for (const o of ops) {
    if (o?.op !== "fromTemplate") continue;
    const why = packRefusal(packs, templateIriOf(country)(o), groups);
    if (why) throw new BadRequest(why);
  }
}

/** Board and device changes on a graph, all or none (checkTemplates first). Nothing is saved. */
export async function runBoards(before: string, ops: BoardChange[], o: { home: string; country: string; lang: Lang; refs?: Record<string, string> }): Promise<{ ttl: string; refs: Record<string, string>; problems: string[] }> {
  const { home, country, lang } = o;
  const templateIri = templateIriOf(country);
  // apply in runs: a template or a layout needs the graph as the ops before it left it
  let ttl = before;
  const refs: Record<string, string> = { ...(o.refs ?? {}) };
  const problems: string[] = [];
  let run: Op[] = [];
  const flush = () => {
    if (!run.length || problems.length) return;
    const r = applyBoards(ttl, run, { homeId: home, country, refs });
    if (r.problems.length) problems.push(...r.problems);
    else { ttl = r.ttl; Object.assign(refs, r.refs); }
    run = [];
  };
  const offers = ops.some((o) => o?.op === "assignArticle" && (o as { seller?: string }).seller) ? await allOffers() : [];
  for (const op of ops) {
    if (problems.length) break;
    if (isDeviceOp(op)) {
      // a device in a room (device-shared): applied in order with the board ops, sharing $refs
      flush();
      if (problems.length) break;
      const r = applyDevices(ttl, [op], { homeId: home, refs });
      if (r.problems.length) problems.push(...r.problems);
      else { ttl = r.ttl; Object.assign(refs, r.refs); }
      continue;
    }
    if (op?.op === "fromTemplate") {
      flush();
      const edition = String(op.edition ?? editionFor(country) ?? "");
      if (!edition) { problems.push(`No board templates for ${country || "this country"} yet.`); break; }
      const tRow = await templates().get(edition);
      if (!tRow) { problems.push(`The ${edition} templates are not written yet.`); break; }
      const tTtl = await templates().read(tRow);
      const iri = templateIri({ ...op, edition });
      try { run = templateOps(tTtl, iri, lang, op.board, op.room); } catch (e) { problems.push((e as Error).message); break; }
      const made = readBoards(ttl).boards.map((b) => b.id);
      flush();
      if (problems.length) break;
      // lay out what the template made: its main board and sub-boards (the boards that are new)
      const fresh = readBoards(ttl).boards.map((b) => b.id).filter((id) => !made.includes(id) || id === op.board);
      run = layoutOps(ttl, op.board ? [...fresh, op.board] : fresh);
      flush();
      continue;
    }
    if (op?.op === "layout") {
      flush();
      run = layoutOps(ttl, op.boards);
      flush();
      continue;
    }
    if (op?.op === "assignArticle" && op.seller) {
      const offer = offers.find((x) => x.seller === op.seller && x.reference === op.reference);
      if (!offer) { problems.push(`${op.seller} offers no article ${op.reference}${offers.length ? "" : " (the catalogue could not be read)"}.`); break; }
      if (!availableIn(offer, country)) { problems.push(`${offer.reference} (${offer.label}) is not sold in ${country}: it is offered in ${offer.countries.map((x) => x.replace("Country_", "")).join(", ") || "no country"}.`); break; }
      // and it must be what the item is: an RCD for an RCD, a 16 A breaker for a 16 A circuit
      flush();
      if (problems.length) break;
      const b = readBoards(ttl);
      const key = String(op.item).startsWith("$") ? refs[String(op.item).slice(1)] ?? "" : String(op.item);
      const is = (x: { id: string; iri: string }) => x.id === key || x.iri === key;
      const circuit = b.circuits.find(is);
      const board = b.boards.find(is);
      const item = b.boards.flatMap((x) => x.items).find((x) => is(x) || (circuit && x.id === circuit.breaker));
      const need = board ? needOfBoard(board) : item ? needOf(item, circuit?.phase ?? (item.circuit ? b.circuits.find((x) => x.id === item.circuit)?.phase : undefined)) : null;
      if (need && !matches(offer, need)) { problems.push(`${offer.reference} (${offer.label}) is no ${need.cls}${need.rating ? ` of ${need.rating} A` : ""}${need.poles ? ` (${need.poles.join("/")})` : ""} for ${(board ?? item)?.label ?? op.item}.`); break; }
    }
    run.push(op as Op);
  }
  flush();
  return { ttl: problems.length ? before : ttl, refs, problems };
}

/**
 * Edits to a home's boards as ops, into a planning option (a new one from the
 * live configuration when none is named), all or none. Besides board.ts's
 * ops: { op: "fromTemplate", template, edition?, board?, room? } builds a board
 * template (ADR 0017) of the home's edition, then lays it out;
 * { op: "layout", boards? } places every unplaced item; assignArticle is
 * checked against the catalogue (on offer in the home's country, and fitting).
 */
export async function changeBoards(home: string, smartHomeId: string | undefined, a: Args, by: string, groups: string[] = []) {
  const c = store();
  const country = countryOf(smartHomeId);
  const lang = langOf(a.lang);
  let ops: BoardChange[];
  try { ops = (typeof a.ops === "string" ? JSON.parse(a.ops) : a.ops) as BoardChange[]; } catch { throw new BadRequest("ops is a list of changes"); }
  if (!Array.isArray(ops) || !ops.length) throw new BadRequest("ops is a list of changes");
  await checkTemplates(ops, country, groups);

  let row;
  if (a.option) {
    const id = String(a.option);
    if (splitOptionId(id).homeId !== home) throw new BadRequest(`${id} is not of this home`);
    row = await c.option(id);
    if (row.status !== "open") throw new BadRequest(`${id} was promoted to ${row.promotedTo}; it is closed. Start a new option.`);
    if (a.baseVersion !== undefined && a.baseVersion !== null && Number(a.baseVersion) !== row.version) {
      const ttl = await c.options.read(row);
      return { status: "conflict", option: row.id, version: row.version, ...view(ttl), findings: await findings(ttl, country, lang), problems: [] };
    }
  } else {
    const head = await c.head(home);
    if (!head) return { status: "invalid", option: "", version: 0, boards: [], circuits: [], rcds: [], findings: [],
      problems: ["The home has no configuration yet. Start with its spaces (where the boards will be), then add the boards."] };
    const made = await c.createOption(home, versionId(home, head.live), String(a.label ?? "").trim() || (a.purpose === "baseline" ? "Baseline" : "Boards"), by, a.purpose ? String(a.purpose) : undefined);
    row = await c.option(made.id);
  }
  const before = await c.options.read(row);

  const { ttl, refs, problems } = await runBoards(before, ops, { home, country, lang });
  if (problems.length) {
    return { status: "invalid", option: row.id, version: row.version, ...view(before), findings: await findings(before, country, lang), problems };
  }
  const saved = await c.options.write(row, ttl, by, { trusted: true });
  if (saved.status === "conflict") {
    return { status: "conflict", option: row.id, version: saved.current.version, ...view(before), findings: await findings(before, country, lang), problems: [] };
  }
  if (saved.status === "invalid") {
    return { status: "invalid", option: row.id, version: row.version, ...view(before), findings: await findings(before, country, lang), problems: saved.problems };
  }
  return { status: "ok", option: row.id, version: saved.version, refs, ...view(ttl), findings: await findings(ttl, country, lang), problems: [] };
}
