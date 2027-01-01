// The configuration operations, the same for the Portal (AppSync,
// configurations) and for edges (edgeConfigurations). The caller has already
// been allowed for the home; `by` says who for the history.

import { store } from "./store";
import { homeVault } from "../home-vault-shared/store";
import { BadRequest, splitOptionId, splitVersionId, versionId } from "./rules";
import { RULES, applySpatial, choices, readSpatial, type Op } from "../spatial-shared/spatial";

const SHORT: Record<string, string> = { dhc: "https://digitalhome.cloud/ontology#", rec: "https://w3id.org/rec#" };
const long = (s: string) => { const m = /^([a-z]+):(.*)$/.exec(String(s ?? "")); return m && SHORT[m[1]] ? SHORT[m[1]] + m[2] : String(s ?? ""); };

type Args = Record<string, unknown>;

/** Everything about a home's configurations: live, every version, the options. */
export async function overview(home: string) {
  const c = store();
  const head = await c.head(home);
  const versions = await c.versions(home);
  const options = await c.listOptions(home);
  return {
    homeId: home,
    live: head ? versionId(home, head.live) : null,
    versions: versions.map((v) => ({
      id: v.id, version: v.version, status: v.status, kind: v.kind, basedOn: v.basedOn ?? null,
      fromOption: v.fromOption ?? null, triples: v.triples, summary: v.summary, at: v.at, by: v.by, purpose: v.purpose ?? null,
    })),
    options: options
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((o) => ({
        id: o.id, label: o.label ?? "", basedOn: o.basedOn ?? null, status: o.status ?? "open",
        promotedTo: o.promotedTo ?? null, version: o.version, updatedAt: o.updatedAt ?? null, updatedBy: o.updatedBy ?? null, purpose: o.purpose ?? null,
        scenario: o.scenario ? { series: o.scenario.series, round: o.scenario.round, letter: o.scenario.letter, asIs: o.scenario.asIs.id, verdict: o.scenario.verdict ?? null } : null,
      })),
  };
}

/** A version or an option, by id: its Turtle as a 15-minute link. */
export async function get(home: string, id: unknown) {
  const c = store();
  const text = String(id ?? "");
  if (/-p[0-9]+$/.test(text)) {
    if (splitOptionId(text).homeId !== home) throw new BadRequest(`${text} is not of this home`);
    const o = await c.option(text);
    return { id: o.id, kind: "option", version: String(o.version), url: await c.options.url(o) };
  }
  if (splitVersionId(text).homeId !== home) throw new BadRequest(`${text} is not of this home`);
  const v = await c.versionById(text);
  return { id: v.id, kind: v.kind, version: v.version, url: await c.url(v.s3Key) };
}

export async function createOption(home: string, a: Args, by: string) {
  const o = await store().createOption(home, String(a.basedOn ?? ""), String(a.label ?? ""), by);
  return { id: o.id, label: o.label, basedOn: o.basedOn, status: o.status, version: o.version };
}

/** Step 1 without `key`: where to PUT the option's new Turtle. Step 2 with it: keep it. */
export async function saveOption(home: string, a: Args, by: string) {
  const c = store();
  const id = String(a.option ?? a.optionId ?? "");
  if (splitOptionId(id).homeId !== home) throw new BadRequest(`${id} is not of this home`);
  const row = await c.option(id);
  const base = Number(a.baseVersion);
  if (!a.key) {
    if (row.status !== "open") throw new BadRequest(`${id} was promoted to ${row.promotedTo}; it is closed`);
    if (base !== row.version) return { status: "conflict", currentVersion: row.version, currentUrl: await c.options.url(row), problems: [] };
    const up = await c.options.stageUpload(id);
    return { status: "ready", key: up.key, url: up.url, headers: up.headers, problems: [] };
  }
  const r = await c.saveOption(id, String(a.key), base, by);
  if (r.status === "conflict") return { status: "conflict", currentVersion: r.current.version, currentUrl: r.current.url, problems: [] };
  if (r.status === "invalid") return { status: "invalid", problems: r.problems };
  return { status: "ok", version: r.version, triples: r.triples, problems: [] };
}

const change = (r: Awaited<ReturnType<ReturnType<typeof store>["promote"]>>) =>
  r.status === "ok"
    ? { status: "ok", id: r.id, version: r.version, summary: r.summary, problems: [] as string[] }
    : r.status === "conflict"
      ? { status: "conflict", live: r.live, problems: [] as string[] }
      : { status: "invalid", problems: r.problems };

export async function promote(home: string, a: Args, by: string) {
  const id = String(a.option ?? a.optionId ?? "");
  if (splitOptionId(id).homeId !== home) throw new BadRequest(`${id} is not of this home`);
  const r = await store().promote(id, by);
  if (r.status === "ok") {
    // photos taken while the plan was worked on now document the new version (ADR 0019)
    await homeVault().regroup(home, id, r.id).catch((err) => console.warn(`[configurations] regroup ${id} → ${r.id}`, err));
  }
  return change(r);
}

/** A live major that changed nothing goes back to the version before it. */
export async function withdraw(home: string, a: Args, by: string) {
  const id = String(a.id ?? a.version ?? "");
  if (splitVersionId(id).homeId !== home) throw new BadRequest(`${id} is not of this home`);
  const tagged = (await homeVault().items(home)).filter((i) => (i.tags ?? []).includes(id)).length;
  return change(await store().withdraw(id, by, tagged));
}

const turtle = (a: Args) => {
  if (typeof a.ttl !== "string" || !a.ttl) throw new BadRequest("ttl is the configuration as Turtle");
  return a.ttl;
};

export const seed = async (home: string, a: Args, by: string) => change(await store().seedFirstLive(home, turtle(a), by));

export const minor = async (home: string, a: Args, by: string) =>
  change(await store().addMinor(home, turtle(a), by, a.expectedLive ? String(a.expectedLive) : undefined));

/* -- a home's spaces (ADR 0025): the tree of a version or option, and edits as ops -- */

/** The Turtle of a version or an option (the live one when no id). */
export async function graphOf(home: string, id: unknown): Promise<{ id: string; kind: string; version: string; ttl: string }> {
  const c = store();
  let text = String(id ?? "");
  if (!text) {
    const head = await c.head(home);
    if (!head) return { id: "", kind: "none", version: "", ttl: "" };
    text = versionId(home, head.live);
  }
  if (/-p[0-9]+$/.test(text)) {
    if (splitOptionId(text).homeId !== home) throw new BadRequest(`${text} is not of this home`);
    const o = await c.option(text);
    return { id: o.id, kind: o.status === "open" ? "option" : "closed", version: String(o.version), ttl: await c.options.read(o) };
  }
  if (splitVersionId(text).homeId !== home) throw new BadRequest(`${text} is not of this home`);
  const v = await c.versionById(text);
  return { id: v.id, kind: v.kind, version: v.version, ttl: await c.text(v.s3Key) };
}

/** The spaces of a version or option, with what may be added at the top. */
export async function spaces(home: string, a: Args) {
  const g = await graphOf(home, a.id);
  const tree = readSpatial(g.ttl);
  return { id: g.id, kind: g.kind, version: g.version, tree, top: choices(tree), ...(a.rules ? { rules: RULES } : {}) };
}

/**
 * Edits to an option's spaces, all or none. No option: a new one from the
 * live configuration ("Spaces", or `label`). `baseVersion` is the option's
 * version the caller read; a newer one is a conflict, and nothing changes.
 */
export async function changeSpaces(home: string, a: Args, by: string, official = false) {
  const c = store();
  let ops: Op[];
  try { ops = (typeof a.ops === "string" ? JSON.parse(a.ops) : a.ops) as Op[]; } catch { throw new BadRequest("ops is a list of changes"); }
  let row;
  if (a.option) {
    const id = String(a.option);
    if (splitOptionId(id).homeId !== home) throw new BadRequest(`${id} is not of this home`);
    row = await c.option(id);
    if (row.status !== "open") throw new BadRequest(`${id} was promoted to ${row.promotedTo}; it is closed. Start a new option.`);
    if (a.baseVersion !== undefined && a.baseVersion !== null && Number(a.baseVersion) !== row.version) {
      return { status: "conflict", option: row.id, version: row.version, tree: readSpatial(await c.options.read(row)), problems: [] };
    }
  } else {
    let head = await c.head(home);
    if (!head) {
      // a home with nothing yet (ADR 0025): its first live version is the home
      // itself, 0001-0000; everything else goes into the option, as always
      const first = Array.isArray(ops) ? ops[0] : undefined;
      const site = first?.op === "add" && !first.parent && RULES.classes[long(first.cls)]?.kind === "site" ? first : undefined;
      const made = applySpatial("", [{ op: "add", cls: site?.cls ?? "dhc:DigitalHome", label: site?.label || String(a.siteLabel ?? "").trim() || "Home", ref: "site" }], { homeId: home });
      if (made.problems.length) return { status: "invalid", option: "", version: 0, tree: readSpatial(""), problems: made.problems };
      const seeded = await c.seedFirstLive(home, made.ttl, by);
      if (seeded.status === "invalid") return { status: "invalid", option: "", version: 0, tree: readSpatial(""), problems: seeded.problems ?? [] };
      if (site) {
        const iri = made.refs.site;
        ops = ops.slice(1).map((o) => ("parent" in o && site.ref && o.parent === `$${site.ref}` ? { ...o, parent: iri } : o));
      }
      head = await c.head(home);
      if (!head) throw new BadRequest("The home's first configuration could not be made.");
      if (!ops.length) {
        const live = await c.versionById(versionId(home, head.live));
        return { status: "ok", option: "", version: 0, live: live.id, refs: made.refs, tree: readSpatial(await c.text(live.s3Key)), problems: [] };
      }
    }
    const made = await c.createOption(home, versionId(home, head.live), String(a.label ?? "").trim() || (a.purpose === "baseline" ? "Baseline" : "Spaces"), by, a.purpose ? String(a.purpose) : undefined);
    row = await c.option(made.id);
  }
  const before = await c.options.read(row);
  const r = applySpatial(before, ops, { homeId: home, official });
  if (r.problems.length) return { status: "invalid", option: row.id, version: row.version, tree: readSpatial(before), problems: r.problems };
  const saved = await c.options.write(row, r.ttl, by, { trusted: true });
  if (saved.status === "conflict") return { status: "conflict", option: row.id, version: saved.current.version, tree: readSpatial(before), problems: [] };
  if (saved.status === "invalid") return { status: "invalid", option: row.id, version: row.version, tree: readSpatial(before), problems: saved.problems };
  return { status: "ok", option: row.id, version: saved.version, refs: r.refs, tree: readSpatial(r.ttl), problems: [] };
}
