// A home's to-be scenarios (darkfactory ADR 0036). A scenario is a planning
// option made from a template on top of the as-is, which goes on being
// recorded meanwhile. Two are compared, the better one is copied into the
// next round. The caller has already been allowed for the home.
//
//   homeScenarios(homeId, op, args)
//     list                              every scenario, and whether its as-is moved on
//     start {asIs?, lang?}              what a new one may be made from: as-is, templates, outside areas
//     compare {a, b?, lang?}            one against the as-is, or two side by side
//   changeHomeScenarios(homeId, op, args)
//     create {series?, asIs?, template, room?, outside, areas, pump, gate, surge, lang?}
//     copy {option, next?}              B of the same round, or the first of the next
//     update {option, baseVersion?}     onto the as-is of today
//     labour {option, lines}            the person's estimates, in euros
//     price {key, amount}               the home's own price for a cost line (null forgets it)
//     wish {option, wish, met}          fulfilled or not, when the plan can't tell (null: ask the plan)
//     decide {option, verdict, note?}   kept or dropped, and why (the site only)
//
// Editing a scenario is editing its option: spaces, boards, network as ever.

import { store, type OptionRow, type Scenario } from "./store";
import { allOffers, checkTemplates, countryOf, findings, runBoards, templatesFor, type BoardChange } from "./boards";
import { BadRequest, splitOptionId, versionId } from "./rules";
import { bom } from "../board-shared/catalogue";
import { readBoards } from "../board-shared/board";
import { captures } from "../capture-shared/store";
import { carryOver, changes, cost, outsideAreas, outsideOps, rowsFor, surgeOp, things, wishes, type Choices, type Lang, type Thing, type Wish } from "../scenario-shared/scenario";
import { readSpatial, type SpaceNode } from "../spatial-shared/spatial";

type Args = Record<string, unknown>;
/** What claude.ai may do: propose and price. Which one is kept is the person's, on the site. */
export const CHAT_SCENARIO_OPS = new Set(["create", "copy", "update", "labour", "price", "wish"]);
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LIMIT = { scenarios: 60, labour: 40, prices: 400, text: 80, note: 500, amount: 1_000_000 };
const langOf = (v: unknown): Lang => (v === "de" || v === "fr" ? v : "en");
const text = (v: unknown, what: string, max: number) => {
  const t = String(v ?? "").trim();
  if (!t || t.length > max) throw new BadRequest(`${what} is 1 to ${max} characters`);
  return t;
};
const euros = (v: unknown, what: string) => {
  const n = Number(v);
  if (v === null || v === "" || !Number.isFinite(n) || n < 0 || n > LIMIT.amount) throw new BadRequest(`${what} is an amount in euros, 0 or more`);
  return Math.round(n * 100) / 100;
};
type Row = OptionRow & { scenario: Scenario };
const nameOf = (s: Pick<Scenario, "series" | "letter" | "round">) => `${s.series} ${s.letter}${s.round}`;

async function scenariosOf(home: string): Promise<Row[]> {
  return (await store().listOptions(home)).filter((o): o is Row => Boolean(o.scenario))
    .sort((a, b) => a.scenario.series.localeCompare(b.scenario.series) || a.scenario.round - b.scenario.round || a.scenario.letter.localeCompare(b.scenario.letter));
}
async function scenario(home: string, id: unknown, open = false): Promise<Row> {
  if (splitOptionId(id).homeId !== home) throw new BadRequest(`${id} is not of this home`);
  const o = await store().option(id);
  if (!o.scenario) throw new BadRequest(`${id} is a planning option, not a scenario`);
  if (open && o.status !== "open") throw new BadRequest(`${o.label} is live (${o.promotedTo}); start a new scenario`);
  return o as Row;
}

interface AsIs { id: string; label: string; version: string; s3Key: string; ttl: string; /** The version a scenario on it is promoted onto. */ basedOn: string }
/**
 * The as-is of today. An open option stays what it is; one that went live,
 * or any version, leads to what is live now. None asked for: the newest open
 * baseline, else the newest open option that is no scenario, else live.
 */
async function asIsOf(home: string, asked?: unknown): Promise<AsIs> {
  const c = store();
  const head = await c.head(home);
  if (!head) throw new BadRequest("The home has no configuration yet. Record its spaces first.");
  const open = (await c.listOptions(home)).filter((o) => (o.status ?? "open") === "open" && !o.scenario);
  const id = String(asked ?? "");
  let opt: OptionRow | undefined;
  if (/-p[0-9]+$/.test(id)) {
    if (splitOptionId(id).homeId !== home) throw new BadRequest(`${id} is not of this home`);
    const o = await c.option(id);
    if (o.scenario) throw new BadRequest(`${o.label} is a scenario; an as-is is what is there`);
    if ((o.status ?? "open") === "open") opt = o;
  } else if (!id) {
    const newest = (xs: OptionRow[]) => xs.sort((x, y) => x.id.localeCompare(y.id, undefined, { numeric: true })).at(-1);
    opt = newest(open.filter((o) => o.purpose === "baseline")) ?? newest(open);
  }
  if (opt) return { id: opt.id, label: opt.label ?? opt.id, version: String(opt.version), s3Key: opt.s3Key!, ttl: await c.options.read(opt), basedOn: opt.basedOn! };
  const live = await c.versionById(versionId(home, head.live));
  return { id: live.id, label: live.version, version: live.version, s3Key: live.s3Key, ttl: await c.text(live.s3Key), basedOn: live.id };
}

/** Has the as-is moved on since the scenario was built or last updated? */
const stale = (s: Scenario, now: AsIs) => now.id !== s.asIs.id || now.version !== s.asIs.version;

const shown = (o: Row, now: AsIs) => ({
  id: o.id, label: o.label ?? "", series: o.scenario.series, round: o.scenario.round, letter: o.scenario.letter, from: o.scenario.from ?? null,
  status: o.status ?? "open", version: o.version, updatedAt: o.updatedAt ?? null,
  asIs: { id: now.id, label: now.label }, behind: o.status === "open" && stale(o.scenario, now),
  choices: o.scenario.choices ?? null, verdict: o.scenario.verdict ?? null, note: o.scenario.note ?? null, notes: o.scenario.notes ?? [], labour: o.scenario.labour ?? [],
});

/* --------------------------------------------------------------- reading -- */

export async function read(home: string, smartHomeId: string | undefined, op: string, a: Args, groups: string[] = []) {
  switch (op) {
    case "list": return list(home);
    case "start": {
      const asIs = await asIsOf(home, a.asIs);
      const rooms: Array<{ id: string; label: string; code?: string; within?: string }> = [];
      const walk = (n: SpaceNode, up?: SpaceNode) => {
        if (n.kind === "room" || n.kind === "zone") rooms.push({ id: n.id, label: n.label, ...(n.code ? { code: n.code } : {}), ...(up ? { within: up.label } : {}) });
        n.children.forEach((c) => walk(c, n));
      };
      const t = readSpatial(asIs.ttl);
      for (const n of [t.site, ...t.loose]) if (n) walk(n);
      const from = (await store().listOptions(home)).filter((o) => (o.status ?? "open") === "open" && !o.scenario).map((o) => ({ id: o.id, label: o.label ?? o.id }));
      return { asIs: { id: asIs.id, label: asIs.label, version: asIs.version }, sources: from, boards: readBoards(asIs.ttl).boards.length, rooms, outside: outsideAreas(asIs.ttl),
        ...(await templatesFor(countryOf(smartHomeId), langOf(a.lang), groups)) };
    }
    case "compare": return compare(home, smartHomeId, a);
    default: throw new BadRequest(`homeScenarios: no op ${op} (list, start, compare)`);
  }
}

async function list(home: string) {
  const rows = await scenariosOf(home);
  const now = new Map<string, AsIs>();
  for (const id of new Set(rows.map((r) => r.scenario.asIs.id))) now.set(id, await asIsOf(home, id));
  return { scenarios: rows.map((r) => shown(r, now.get(r.scenario.asIs.id)!)) };
}

/** Every wish handed in on a Design walk. */
async function wishesOf(home: string): Promise<Wish[]> {
  const s = captures();
  const walks = (await s.list(home)).filter((w) => w.stage === "design" && !w.withdrawn && w.status !== "open");
  const drafts = await Promise.all(walks.map((w) => s.readDraft(w)));
  return drafts.flatMap((d) => d.entries.filter((e) => e.kind === "wish").map((e) => ({
    id: `${d.id}/${e.id}`, want: e.want ?? "add", room: { iri: e.room.iri, label: e.room.label }, functions: e.functions, device: e.device, notes: e.notes,
  })));
}

/** One scenario against the as-is it was built on, or two side by side. */
async function compare(home: string, smartHomeId: string | undefined, a: Args) {
  const c = store();
  const lang = langOf(a.lang), country = countryOf(smartHomeId);
  const ids = [a.a, ...(a.b ? [a.b] : [])];
  if (a.a === a.b) throw new BadRequest("Two different scenarios are compared.");
  const rows = await Promise.all(ids.map((id) => scenario(home, id)));
  const [offers, wanted, head] = await Promise.all([allOffers(), wishesOf(home), c.head(home)]);
  const prices = head?.prices ?? {};
  const maps: Array<Map<string, Thing>> = [];
  const sides = [];
  for (const o of rows) {
    const now = await asIsOf(home, o.scenario.asIs.id);
    const [ttl, was] = await Promise.all([c.options.read(o), c.text(o.scenario.asIs.s3Key)]);
    const mine = things(ttl), before = things(was);
    maps.push(mine);
    const b = readBoards(ttl);
    const old = readBoards(was);
    const asIsItems = new Set([...old.boards.map((x) => x.id), ...old.boards.flatMap((x) => x.items.map((i) => i.id))]);
    const boards = b.boards.filter((x) => x.kind === "board");
    const f = await findings(ttl, country, lang);
    const w = wishes(wanted, before, mine, o.scenario.wishes ?? {}, lang);
    const count = (s: string) => f.filter((x) => x.severity === s).length;
    sides.push({
      ...shown(o, now),
      facts: {
        boards: boards.length, modules: boards.reduce((n, x) => n + x.capacity, 0), used: boards.reduce((n, x) => n + x.used, 0),
        rcds: b.rcds.length, circuits: b.circuits.length, points: [...mine.values()].filter((t) => t.group === "point" || (t.group === "device" && t.facts.circuit)).length,
      },
      cost: cost(bom(b, offers, country).lines, before, mine, asIsItems, prices, o.scenario.labour ?? []),
      work: changes(before, mine),
      rules: { errors: count("error"), warnings: count("warning"), list: f.map(({ severity, label, message }) => ({ severity, label, message })) },
      wishes: { total: w.length, met: w.filter((x) => x.met).length, open: w.filter((x) => x.met === null).length, list: w },
    });
  }
  return { sides, differences: maps.length === 2 ? changes(maps[0], maps[1], true) : [] };
}

/* -------------------------------------------------------------- changing -- */

export async function change(home: string, smartHomeId: string | undefined, op: string, a: Args, by: string, groups: string[] = []) {
  const c = store();
  switch (op) {
    case "create": return create(home, smartHomeId, a, by, groups);
    case "copy": {
      const o = await scenario(home, a.option);
      const s = o.scenario, round = s.round + (a.next ? 1 : 0);
      const made: Scenario = { ...s, round, letter: await letterFor(home, s.series, round), from: o.id };
      delete made.verdict; delete made.note; delete made.notes;
      const row = await c.createOption(home, o.basedOn!, nameOf(made), by, "design", { ttl: await c.options.read(o), scenario: made });
      return { status: "ok", option: row.id, label: row.label, problems: [] };
    }
    case "update": return update(home, a, by);
    case "labour": {
      const o = await scenario(home, a.option, true);
      const lines = a.lines;
      if (!Array.isArray(lines) || lines.length > LIMIT.labour) throw new BadRequest(`lines is a list of at most ${LIMIT.labour} estimates`);
      await c.setScenario(o.id, { ...o.scenario, labour: lines.map((l) => ({ label: text(l?.label, "An estimate's name", LIMIT.text), amount: euros(l?.amount, "An estimate") })) });
      return { status: "ok", option: o.id, problems: [] };
    }
    case "price": {
      const head = await c.head(home);
      if (!head) throw new BadRequest("The home has no configuration yet.");
      const prices = { ...(head.prices ?? {}) }, key = text(a.key, "A price's key", 120);
      if (a.amount === null || a.amount === "" || a.amount === undefined) delete prices[key];
      else prices[key] = euros(a.amount, "A price");
      if (Object.keys(prices).length > LIMIT.prices) throw new BadRequest(`At most ${LIMIT.prices} prices in a home.`);
      await c.setPrices(home, prices);
      return { status: "ok", problems: [] };
    }
    case "wish": {
      const o = await scenario(home, a.option, true);
      const said = { ...(o.scenario.wishes ?? {}) }, id = text(a.wish, "A wish", 120);
      if (a.met === null || a.met === undefined) delete said[id]; else said[id] = a.met === true;
      await c.setScenario(o.id, { ...o.scenario, wishes: said });
      return { status: "ok", option: o.id, problems: [] };
    }
    case "decide": {
      const o = await scenario(home, a.option, true);
      const s = { ...o.scenario };
      if (a.verdict === null || a.verdict === undefined || a.verdict === "") delete s.verdict;
      else if (a.verdict === "kept" || a.verdict === "dropped") s.verdict = a.verdict;
      else throw new BadRequest("verdict is kept or dropped");
      if (a.note !== undefined) { const n = String(a.note ?? "").trim(); if (n) s.note = text(n, "A note", LIMIT.note); else delete s.note; }
      await c.setScenario(o.id, s);
      return { status: "ok", option: o.id, problems: [] };
    }
    default: throw new BadRequest(`changeHomeScenarios: no op ${op} (create, copy, update, labour, price, wish, decide)`);
  }
}

/** The first letter free in a series' round. */
async function letterFor(home: string, series: string, round: number): Promise<string> {
  const all = await scenariosOf(home);
  if (all.length >= LIMIT.scenarios) throw new BadRequest(`At most ${LIMIT.scenarios} scenarios in a home.`);
  const taken = new Set(all.filter((o) => o.scenario.series === series && o.scenario.round === round).map((o) => o.scenario.letter));
  const free = [...LETTERS].find((l) => !taken.has(l));
  if (!free) throw new BadRequest(`${series} has ${LETTERS.length} scenarios in round ${round}; start the next round.`);
  return free;
}

async function create(home: string, smartHomeId: string | undefined, a: Args, by: string, groups: string[]) {
  const c = store();
  const lang = langOf(a.lang), country = countryOf(smartHomeId);
  const mode = String(a.outside ?? "none");
  if (mode !== "none" && mode !== "rcd" && mode !== "subboard") throw new BadRequest("outside is none, rcd (its own RCD on the main board) or subboard");
  const choices: Choices = {
    template: text(a.template, "A template", 120), ...(a.room ? { room: String(a.room) } : {}), outside: mode,
    areas: Array.isArray(a.areas) ? [...new Set(a.areas.map(String))].slice(0, 40) : [], pump: a.pump === true, gate: a.gate === true, surge: a.surge !== false,
  };
  const series = a.series ? text(a.series, "A series", 40) : { en: "Electrical", de: "Elektro", fr: "Électricité" }[lang];
  const asIs = await asIsOf(home, a.asIs);
  const areas = outsideAreas(asIs.ttl).filter((x) => choices.areas.includes(x.id));
  if (mode !== "none" && areas.length !== choices.areas.length) throw new BadRequest("An area picked is no outside area of this as-is.");

  const start: BoardChange[] = [{ op: "fromTemplate", template: choices.template, ...(choices.room ? { room: choices.room } : {}) }];
  await checkTemplates(start, country, groups);
  const opts = { home, country, lang };
  const invalid = (problems: string[]) => ({ status: "invalid", option: "", label: "", problems });
  let r = await runBoards(asIs.ttl, start, opts);
  if (r.problems.length) return invalid(r.problems);
  const main = r.refs.main;
  const more: BoardChange[] = [...(choices.surge ? [surgeOp(main, lang)] : []), ...outsideOps(choices, areas, main, lang)];
  if (more.length) r = await runBoards(r.ttl, more, { ...opts, refs: r.refs });
  if (r.problems.length) return invalid(r.problems);
  // room to grow on every board this scenario brought, then each item to its place
  const had = new Set(readBoards(asIs.ttl).boards.map((b) => b.id));
  const fresh = readBoards(r.ttl).boards.filter((b) => b.kind === "board" && !had.has(b.id));
  const grow: BoardChange[] = fresh.filter((b) => rowsFor(b.used, b.rows, b.modulesPerRow) > b.rows)
    .map((b) => ({ op: "setBoard", board: b.iri, rows: rowsFor(b.used, b.rows, b.modulesPerRow) }));
  r = await runBoards(r.ttl, [...grow, { op: "layout", boards: fresh.map((b) => b.id) }], opts);
  if (r.problems.length) return invalid(r.problems);

  const made: Scenario = { series, round: 1, letter: await letterFor(home, series, 1), asIs: { id: asIs.id, version: asIs.version, s3Key: asIs.s3Key }, choices: { ...choices } };
  const row = await c.createOption(home, asIs.basedOn, nameOf(made), by, "design", { ttl: r.ttl, scenario: made });
  return { status: "ok", option: row.id, label: row.label, problems: [] };
}

async function update(home: string, a: Args, by: string) {
  const c = store();
  const o = await scenario(home, a.option, true);
  if (a.baseVersion !== undefined && a.baseVersion !== null && Number(a.baseVersion) !== o.version) return { status: "conflict", option: o.id, version: o.version, notes: [], problems: [] };
  const now = await asIsOf(home, o.scenario.asIs.id);
  if (!stale(o.scenario, now)) return { status: "ok", option: o.id, version: o.version, notes: [], problems: [] };
  const r = carryOver(await c.text(o.scenario.asIs.s3Key), await c.options.read(o), now.ttl);
  const saved = await c.options.write(o, r.ttl, by, { trusted: true });
  if (saved.status === "conflict") return { status: "conflict", option: o.id, version: saved.current.version, notes: [], problems: [] };
  if (saved.status === "invalid") return { status: "invalid", option: o.id, version: o.version, notes: [], problems: saved.problems };
  await c.setScenario(o.id, { ...o.scenario, asIs: { id: now.id, version: now.version, s3Key: now.s3Key }, notes: r.notes }, now.basedOn);
  return { status: "ok", option: o.id, version: saved.version, notes: r.notes, problems: [] };
}
