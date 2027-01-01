import { CONCEPTS } from "./concepts.generated";
import type { Concept } from "./concepts.generated";
import { census, describe, find, labelOf, long, parse, rooms, short } from "./graph";
import type { Graph } from "./graph";
import type { Found } from "../cadastre-shared/cadastre";
import { choices, type Op, type SpaceNode, type Tree } from "../spatial-shared/spatial";
import { baselineOps, withRooms, type Draft } from "../capture-shared/capture";

/**
 * The tools claude.ai sees (darkfactory ADR 0022). Each calls AppSync through
 * the Port, as the person, so it can do exactly what they can on the site.
 * Write tools say what they change; the server instructions tell Claude to
 * show it and wait for a yes. Promoting an option is offered by profile:
 * dhc-admins and dhc-professional; the configurations function checks the
 * same again (the second line).
 */

export interface Port {
  site: string;
  /** The person's groups, from their token. */
  groups: string[];
  gql<T = Record<string, unknown>>(query: string, variables?: Record<string, unknown>): Promise<T>;
  person(): Promise<{ name?: string; email?: string }>;
  /** A presigned GET of the configurations bucket. */
  text(url: string): Promise<string>;
  /** A presigned PUT to the configurations bucket's staging. */
  put(url: string, body: string): Promise<void>;
  /** A presigned GET of the home's storage (a vault photo), as base64, at most `max` bytes. */
  bytes(url: string, max: number): Promise<{ data: string; mimeType: string }>;
}
/** Images a tool shows besides its answer: sent as MCP image content. */
export interface Images { images?: Array<{ data: string; mimeType: string; caption?: string }> }

type Args = Record<string, unknown>;
interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  run(args: Args, port: Port): Promise<unknown>;
}

/** Making an option live is the person's approval, given on the site only (darkfactory ADR 0033). */
const approve = (port: Port) => `The person reviews and approves it on the site, which makes it live: ${port.site}configurations/`;
/** At most this much Turtle goes back in one answer. */
export const TURTLE_MAX = 60_000;

const str = (v: unknown, what: string): string => {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s) throw new Error(`${what} is needed.`);
  return s;
};
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const HOME = { type: "string", description: "The home: its SmartHome ID (e.g. DE-80331-MAR12-01) or its id (h-…)." };
const VERSION = { type: "string", description: "A version (MMMM-mmmm) or a planning option (<homeId>-pNN); the live one when left out." };
const READ = { readOnlyHint: true, openWorldHint: false };

/* -- AppSync ---------------------------------------------------------------- */

const Q = {
  organisations: `query O($op: String!, $args: AWSJSON) { organisations(op: $op, args: $args) }`,
  inventory: `query I($op: String!, $args: AWSJSON) { inventory(op: $op, args: $args) }`,
  changeInventory: `mutation C($op: String!, $args: AWSJSON) { changeInventory(op: $op, args: $args) }`,
  overview: `query V($homeId: String!) { homeConfigurations(homeId: $homeId) { homeId live
    versions { id kind basedOn fromOption triples summary at status }
    options { id label basedOn status promotedTo version updatedAt } } }`,
  graph: `query G($homeId: String!, $id: String!) { homeConfigurationGraph(homeId: $homeId, id: $id) { id kind version url } }`,
  createOption: `mutation N($homeId: String!, $basedOn: String!, $label: String!) { createHomeConfigOption(homeId: $homeId, basedOn: $basedOn, label: $label) { id label basedOn version } }`,
  saveOption: `mutation S($homeId: String!, $option: String!, $baseVersion: Int!, $key: String) { saveHomeConfigOption(homeId: $homeId, option: $option, baseVersion: $baseVersion, key: $key) { status key url version triples currentVersion problems } }`,
  spaces: `query SP($homeId: String!, $id: String) { homeSpaces(homeId: $homeId, id: $id) }`,
  proposeTerms: `mutation PT($turtle: String!, $why: String!) { proposeTerms(turtle: $turtle, why: $why) }`,
  termProposals: `query TP { termProposals }`,
  changeSpaces: `mutation CS($homeId: String!, $option: String, $ops: AWSJSON!, $label: String, $purpose: String) { changeHomeSpaces(homeId: $homeId, option: $option, ops: $ops, label: $label, purpose: $purpose) }`,
  cadastre: `query CA($homeId: String!, $id: String, $query: AWSJSON) { homeCadastre(homeId: $homeId, id: $id, query: $query) }`,
  importCadastre: `mutation IC($homeId: String!, $option: String, $pick: AWSJSON!, $label: String) { importHomeCadastre(homeId: $homeId, option: $option, pick: $pick, label: $label) }`,
  boards: `query HB($homeId: String!, $id: String, $types: Boolean) { homeBoards(homeId: $homeId, id: $id, types: $types) }`,
  network: `query HN($homeId: String!, $id: String, $types: Boolean) { homeNetwork(homeId: $homeId, id: $id, types: $types) }`,
  changeNetwork: `mutation CN($homeId: String!, $option: String, $ops: AWSJSON!, $label: String) { changeHomeNetwork(homeId: $homeId, option: $option, ops: $ops, label: $label) }`,
  changeBoards: `mutation CB($homeId: String!, $option: String, $ops: AWSJSON!, $label: String, $purpose: String) { changeHomeBoards(homeId: $homeId, option: $option, ops: $ops, label: $label, purpose: $purpose) }`,
  capture: `query HC($homeId: String!, $op: String!, $args: AWSJSON) { homeCapture(homeId: $homeId, op: $op, args: $args) }`,
  changeCapture: `mutation CC($homeId: String!, $op: String!, $args: AWSJSON) { changeHomeCapture(homeId: $homeId, op: $op, args: $args) }`,
  scenarios: `query HS($homeId: String!, $op: String!, $args: AWSJSON) { homeScenarios(homeId: $homeId, op: $op, args: $args) }`,
  changeScenarios: `mutation XS($homeId: String!, $op: String!, $args: AWSJSON) { changeHomeScenarios(homeId: $homeId, op: $op, args: $args) }`,
  bom: `query BM($homeId: String!, $id: String, $sellers: [String]) { homeBoardBom(homeId: $homeId, id: $id, sellers: $sellers) }`,
  catalogue: `query BC($homeId: String!, $query: AWSJSON!) { boardCatalogue(homeId: $homeId, query: $query) }`,
};

/** AWSJSON answers come back encoded once more by AppSync: unwrap them. */
const unwrap = (v: unknown): unknown => {
  let out = v;
  while (typeof out === "string") out = JSON.parse(out);
  return out;
};
const op = async (port: Port, field: "organisations" | "inventory" | "changeInventory", name: string, args: Args = {}) =>
  unwrap((await port.gql<Record<string, unknown>>(Q[field], { op: name, args: JSON.stringify(args) }))[field]);

interface HomeRow { homeId: string; smartHomeId: string; city?: string; isDemo?: boolean; owned?: boolean }
interface OrgRow { orgId: string; name: string; role: string; personalOf?: string; homes: HomeRow[] }

const myOrgs = async (port: Port) => (await op(port, "organisations", "mine")) as OrgRow[];

/** A home by SmartHome ID or homeId, among the person's own. */
async function homeOf(port: Port, ref: unknown): Promise<HomeRow & { orgId: string; orgName: string }> {
  const want = str(ref, "The home");
  for (const o of await myOrgs(port)) {
    const h = o.homes.find((x) => x.homeId === want || x.smartHomeId.toLowerCase() === want.toLowerCase());
    if (h) return { ...h, orgId: o.orgId, orgName: o.name };
  }
  throw new Error(`No home ${want} among yours.`);
}

interface Overview {
  homeId: string;
  live?: string;
  versions: { id: string; kind: string; triples?: number; summary?: string; at?: string; status?: string }[];
  options: { id: string; label?: string; basedOn?: string; status?: string; version?: number; updatedAt?: string }[];
}
const overview = async (port: Port, homeId: string) =>
  (await port.gql<{ homeConfigurations: Overview }>(Q.overview, { homeId })).homeConfigurations;

/** A configuration's graph: the live one unless a version or option is named. */
async function graphOf(port: Port, homeId: string, version?: unknown): Promise<{ id: string; turtle: string; g: Graph }> {
  let id = typeof version === "string" && version.trim() ? version.trim() : "";
  if (!id) {
    id = (await overview(port, homeId)).live ?? "";
    if (!id) throw new Error("This home has no live configuration yet: it is designed in the Designer first.");
  }
  const r = (await port.gql<{ homeConfigurationGraph: { url?: string } }>(Q.graph, { homeId, id })).homeConfigurationGraph;
  if (!r?.url) throw new Error(`No configuration ${id}.`);
  const turtle = await port.text(r.url);
  return { id, turtle, g: parse(turtle) };
}

export function firstNameOf(a: Record<string, string>): string | undefined {
  const n = a.given_name || a.name || (a.email ? a.email.split("@")[0] : "");
  return n ? n.split(/[\s._-]+/)[0].replace(/^./, (c) => c.toUpperCase()) : undefined;
}

/* -- the T-Box -------------------------------------------------------------- */

export function conceptsFor(q: string): { matches: (Concept & { subclasses: string[] })[]; more: number } {
  const want = q.trim().toLowerCase();
  const full = long(q.trim());
  const local = (c: Concept) => c.iri.split(/[#/]/).pop()!.toLowerCase();
  const exact = CONCEPTS.filter((c) => c.iri === full || local(c) === want || c.label?.toLowerCase() === want);
  const partial = exact.length ? [] : CONCEPTS.filter((c) => local(c).includes(want) || c.label?.toLowerCase().includes(want));
  const all = [...exact, ...partial];
  return {
    matches: all.slice(0, 8).map((c) => ({
      ...c, iri: short(c.iri), sub: c.sub?.map(short), props: c.props?.map((p) => ({ iri: short(p.iri), ...(p.range ? { range: short(p.range) } : {}) })),
      subclasses: CONCEPTS.filter((x) => x.sub?.includes(c.iri)).map((x) => short(x.iri)),
    })),
    more: Math.max(0, all.length - 8),
  };
}


/* -- a home's spaces (ADR 0025) --------------------------------------------- */

interface Spaces { id: string; kind: string; version: string; tree: Tree; top: ReturnType<typeof choices> }
const spacesOf = async (port: Port, homeId: string, id?: unknown) =>
  unwrap((await port.gql<{ homeSpaces: unknown }>(Q.spaces, { homeId, id: typeof id === "string" && id.trim() ? id.trim() : null })).homeSpaces) as Spaces;

/** A tree a chat reads: short ids, fields, children, how many things are in each space. */
const compact = (n: SpaceNode): Record<string, unknown> => ({
  id: n.id, type: n.cls, name: n.label, ...(n.code ? { number: n.code } : {}), ...(Object.keys(n.fields).length ? { fields: n.fields } : {}),
  ...(n.plan ? { drawn: true } : {}), ...(n.spans?.length ? { spansRooms: n.spans.map((r) => r.slice(r.lastIndexOf("/") + 1)) } : {}), ...(n.proLevel ? { proEdgeLevel: n.proLevel } : {}),
  ...(n.openings?.length ? { doors: n.openings.filter((o) => o.kind === "door").length, windows: n.openings.filter((o) => o.kind === "window").length } : {}),
  ...(n.located.length ? { contains: n.located.slice(0, 12).map((l) => l.label || l.id), containsCount: n.located.length } : {}),
  ...(n.children.length ? { children: n.children.map(compact) } : {}),
});
const shownTree = (t: Tree) => ({
  site: t.site ? compact(t.site) : null, ...(t.parcels ? { parcels: t.parcels.map((p) => ({ parcel: p.ref, name: p.label, m2: p.m2, iri: short(p.iri) })) } : {}), ...(t.loose.length ? { notOnALevel: t.loose.map(compact) } : {}),
  ...(t.suggestions.length ? { suggestions: t.suggestions.map((x) => ({ say: x.say, ops: x.ops })) } : {}),
});

/** A space by its id (room-…), its IRI, or its name when only one has it. */
function spaceIn(t: Tree, ref: unknown, what = "The space"): string {
  const want = str(ref, what);
  if (want.startsWith("$")) return want;
  const all: SpaceNode[] = [];
  const walk = (n: SpaceNode) => { all.push(n); n.children.forEach(walk); };
  if (t.site) walk(t.site);
  t.loose.forEach(walk);
  const hit = all.filter((n) => n.iri === want || n.id === want || short(n.iri) === want);
  if (hit.length === 1) return hit[0].iri;
  const named = all.filter((n) => n.label.trim().toLowerCase() === want.toLowerCase());
  if (named.length === 1) return named[0].iri;
  const numbered = all.filter((n) => n.code && (n.code === want || `${n.code} ${n.label}`.toLowerCase() === want.toLowerCase()));
  if (numbered.length === 1) return numbered[0].iri;
  throw new Error(named.length > 1 ? `${named.length} spaces are called ${want}: name it by its id (${named.map((n) => n.id).join(", ")}).` : `No space ${want}.`);
}

/** Send ops to an option (a new one from the live configuration when none is named). */
async function changeSpacesOf(port: Port, homeId: string, option: unknown, ops: Op[], label?: unknown, purpose?: string) {
  return changedSpaces(port, unwrap((await port.gql<{ changeHomeSpaces: unknown }>(Q.changeSpaces, {
    homeId, option: typeof option === "string" && option.trim() ? option.trim() : null, ops: JSON.stringify(ops),
    label: typeof label === "string" && label.trim() ? label.trim() : null, purpose: purpose ?? null,
  })).changeHomeSpaces));
}
function changedSpaces(port: Port, answer: unknown) {
  const r = answer as { status: string; option: string; version: number; tree: Tree; problems: string[]; refs?: Record<string, string> };
  return {
    status: r.status, option: r.option, version: r.version, ...(r.problems.length ? { problems: r.problems } : {}), refs: r.refs ?? {},
    spaces: shownTree(r.tree),
    next: r.status === "ok" ? `The option ${r.option} holds it; nothing is live yet. ${approve(port)}` : undefined,
  };
}
const SPACE_FIELDS = { type: "object", description: "Fields of its type, as spatial_types lists them, e.g. {\"dhc:levelNumber\": 0} or {\"dhc:fenced\": true}. null clears one.", additionalProperties: true };
/* -- a home's boards (ADR 0027) -- */
interface BoardsAnswer {
  status?: string; option?: string; version?: number | string; id?: string; kind?: string; country?: string; edition?: string | null;
  boards: Array<{ id: string; kind: string; label: string; rows: number; modulesPerRow: number; capacity: number; used: number;
    room?: { label: string }; fedBy?: { circuit: string; from?: string }; article?: unknown; fields: Array<{ id: string; kind: string; label: string }>;
    items: Array<Record<string, unknown>> }>;
  circuits: Array<Record<string, unknown>>; findings: Array<{ severity: string; rule: string; item: string; label: string; message: string }>;
  problems?: string[]; types?: unknown; refs?: Record<string, string>; devices?: Array<Record<string, unknown>>;
}
/** The boards as a chat reads them: no IRIs, each item where it sits. */
const shownBoards = (r: BoardsAnswer) => ({
  boards: r.boards.map((b) => ({
    id: b.id, kind: b.kind, name: b.label, size: `${b.rows} × ${b.modulesPerRow} modules`, used: `${b.used} of ${b.capacity}`,
    ...(b.room ? { room: b.room.label } : {}), ...(b.fedBy ? { fedBy: b.fedBy } : {}), ...(b.article ? { article: b.article } : {}),
    ...(b.fields.length ? { fields: b.fields.map((f) => f.kind) } : {}),
    items: b.items.map(({ iri: _iri, ...it }) => it),
  })),
  circuits: r.circuits.map(({ iri: _iri, ...c }) => ({ ...c, endpoints: ((c.endpoints as Array<Record<string, unknown>>) ?? []).map(({ iri: _i, room, ...e }) => ({ ...e, ...(room ? { room: (room as { label: string }).label } : {}) })) })),
  devices: (r.devices ?? []).map(({ iri: _iri, room, ...d }) => ({ ...d, ...(room ? { room: (room as { label: string }).label, roomId: String((room as { iri: string }).iri).replace(/^.*\//, "") } : {}) })),
  findings: r.findings,
});
async function boardsOf(port: Port, homeId: string, version: unknown, types = false): Promise<BoardsAnswer> {
  const id = typeof version === "string" && version.trim() ? version.trim() : null;
  return unwrap((await port.gql<{ homeBoards: unknown }>(Q.boards, { homeId, id, types })).homeBoards) as BoardsAnswer;
}
async function changeBoardsOf(port: Port, homeId: string, option: unknown, ops: unknown[], label?: unknown, purpose?: string) {
  const r = unwrap((await port.gql<{ changeHomeBoards: unknown }>(Q.changeBoards, {
    homeId, option: typeof option === "string" && option.trim() ? option.trim() : null, ops: JSON.stringify(ops),
    label: typeof label === "string" && label.trim() ? label.trim() : null, purpose: purpose ?? null,
  })).changeHomeBoards) as BoardsAnswer;
  return {
    status: r.status, option: r.option, version: r.version, ...(r.problems?.length ? { problems: r.problems } : {}),
    ...(r.refs && Object.keys(r.refs).length ? { made: Object.fromEntries(Object.entries(r.refs).map(([k, v]) => [k, v.replace(/^.*\//, "")])) } : {}),
    ...shownBoards(r),
    next: r.status === "ok" ? `The option ${r.option} holds it; nothing is live yet. ${approve(port)}` : undefined,
  };
}

/* The network (darkfactory ADR 0032): ids, not IRIs, and the scan beside each device. */
type NetAnswer = {
  id?: string; kind?: string; status?: string; option?: string; version?: number; problems?: string[]; refs?: Record<string, string>;
  network: { subnet?: string; dhcpStart?: string; dhcpEnd?: string; gateway?: { label: string; ip?: string };
    devices: Array<{ iri: string; id: string; label: string; role: string; room?: { label: string }; ip?: string; mac?: string; hostname?: string; addressing?: string;
      uplink?: { iri: string; label: string; medium?: string }; mount?: { cabinet: string; position: number; height: number }; toVerify?: boolean }>;
    cabinets: Array<{ id: string; label: string; form: string; size: number; room?: { label: string }; devices: Array<{ label: string; position: number; height: number }> }> };
  findings: Array<{ level: string; message: string }>; reservations: Array<Record<string, string>>;
  suggestion: { ops: Array<{ device: string; ip?: string; addressing?: string }>; left: string[] };
  scan?: { at: string; devices: Array<{ iri: string; status: string; seen?: Record<string, unknown> }>; unknown: Array<Record<string, unknown>> } | null;
  types?: unknown;
};
const idOf = (iri: string) => iri.replace(/^.*\//, "");
function shownNetwork(r: NetAnswer) {
  const n = r.network;
  const seen = new Map((r.scan?.devices ?? []).map((d) => [d.iri, d]));
  const label = new Map(n.devices.map((d) => [d.iri, d.label]));
  return {
    network: { subnet: n.subnet ?? null, dhcpRange: n.dhcpStart && n.dhcpEnd ? `${n.dhcpStart}–${n.dhcpEnd}` : null, gateway: n.gateway ?? null },
    devices: n.devices.map((d) => ({
      id: d.id, name: d.label, role: d.role, room: d.room?.label ?? null, ip: d.ip ?? null, mac: d.mac ?? null, hostname: d.hostname ?? null,
      addressing: d.addressing ?? null, uplink: d.uplink ? `${d.uplink.label}${d.uplink.medium ? ` (${d.uplink.medium})` : ""}` : null,
      ...(d.mount ? { cabinet: { id: idOf(d.mount.cabinet), at: d.mount.position, height: d.mount.height } } : {}),
      ...(d.toVerify ? { toVerify: true } : {}),
      ...(r.scan ? { scan: seen.get(d.iri)?.status ?? "notSeen", ...(seen.get(d.iri)?.seen ? { seenAs: seen.get(d.iri)!.seen } : {}) } : {}),
    })),
    cabinets: n.cabinets.map((c) => ({ id: c.id, name: c.label, form: c.form, [c.form === "rack" ? "units" : "shelves"]: c.size, room: c.room?.label ?? null,
      holds: c.devices.map((d) => `${c.form === "rack" ? "U" : "shelf "}${d.position}${d.height > 1 ? `–${d.position + d.height - 1}` : ""}: ${d.label}`) })),
    findings: r.findings.map((f) => `${f.level}: ${f.message}`),
    reservations: r.reservations,
    suggested: r.suggestion.ops.map((o) => `${label.get(o.device) ?? idOf(o.device)} → ${o.ip} (${o.addressing})`),
    ...(r.scan ? { scan: { at: r.scan.at, notInConfiguration: r.scan.unknown } } : { scan: null }),
  };
}
async function networkOf(port: Port, homeId: string, version: unknown, types = false): Promise<NetAnswer> {
  const id = typeof version === "string" && version.trim() ? version.trim() : null;
  return unwrap((await port.gql<{ homeNetwork: unknown }>(Q.network, { homeId, id, types })).homeNetwork) as NetAnswer;
}

const OPTION = { type: "string", description: "The open planning option to change (<homeId>-pNN). Left out: a new option from the live configuration." };

/* -- recording a home's as-is on a phone (ADR 0029) -- */
interface Walk { id: string; label: string; status: string; entries: number; createdAt: string; createdBy: string; submittedAt?: string; takenAt?: string; option?: string; source?: string; stage?: string; withdrawn: boolean; expiresAt: string }
async function captureOf<T>(port: Port, homeId: string, op: string, args: Record<string, unknown> = {}): Promise<T> {
  return unwrap((await port.gql<{ homeCapture: unknown }>(Q.capture, { homeId, op, args: JSON.stringify(args) })).homeCapture) as T;
}
async function changeCaptureOf<T>(port: Port, homeId: string, op: string, args: Record<string, unknown>): Promise<T> {
  return unwrap((await port.gql<{ changeHomeCapture: unknown }>(Q.changeCapture, { homeId, op, args: JSON.stringify(args) })).changeHomeCapture) as T;
}
const WALK = { type: "string", description: "The walk's id (c-…) from capture_inbox." };
const PHOTO_MAX = 4_500_000;

/* -- the tools -------------------------------------------------------------- */

export const TOOLS: Tool[] = [
  {
    name: "hello",
    title: "Hello",
    description: "Who is signed in: their first name, organisations and homes. Call it for \"dhc hello\".",
    inputSchema: obj({}),
    annotations: READ,
    async run(_a, port) {
      const [me, orgs] = await Promise.all([port.person(), myOrgs(port)]);
      return {
        firstName: me.name,
        organisations: orgs.map((o) => ({ name: o.name, role: o.role, homes: o.homes.map((h) => h.smartHomeId) })),
        next: "Ask about a home: what is in it, which rooms it has, what a device or circuit is connected to.",
      };
    },
  },
  {
    name: "setup",
    title: "Setup",
    description: "How to get started with digitalhome.cloud in claude.ai. Call it for \"dhc setup\"; walk through the steps one at a time.",
    inputSchema: obj({}),
    annotations: READ,
    async run(_a, port) {
      return {
        steps: [
          "This connector is added: you are signed in as yourself, and Claude sees exactly what you see on the site.",
          'Make a claude.ai Project for your home and add this instruction: "Use dhc for my homes; show me what will change before you change anything."',
          'Try: "dhc hello", then "Which rooms does my home have?" or "What is on circuit 3?"',
          `Review a planning option and make it live on the site: ${port.site}`,
        ],
      };
    },
  },
  {
    name: "homes",
    title: "Homes",
    description: "The person's homes, by organisation: SmartHome ID, id, city, whether they own it.",
    inputSchema: obj({}),
    annotations: READ,
    async run(_a, port) {
      return (await myOrgs(port)).map((o) => ({
        organisation: o.name, orgId: o.orgId, role: o.role,
        homes: o.homes.map((h) => ({ smartHomeId: h.smartHomeId, homeId: h.homeId, city: h.city, owned: h.owned, demo: h.isDemo })),
      }));
    },
  },
  {
    name: "home",
    title: "A home",
    description: "A summary of one home's twin: the live configuration, how many versions and planning options it has, its rooms and areas, and what it is made of (things per class).",
    inputSchema: obj({ home: HOME }, ["home"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const v = await overview(port, h.homeId);
      const base = { smartHomeId: h.smartHomeId, homeId: h.homeId, organisation: h.orgName, live: v.live ?? null, versions: v.versions.length, openOptions: v.options.filter((o) => o.status !== "promoted").map((o) => ({ id: o.id, label: o.label })) };
      if (!v.live) return { ...base, note: "No live configuration yet: it is designed in the Designer first." };
      const { g } = await graphOf(port, h.homeId, v.live);
      return { ...base, triples: g.size, rooms: rooms(g).map((r) => ({ label: r.label ?? r.iri, within: r.within })), madeOf: census(g) };
    },
  },
  {
    name: "versions",
    title: "Versions and options",
    description: "A home's configuration history: every version (live, superseded, legacy) and every planning option.",
    inputSchema: obj({ home: HOME }, ["home"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      return overview(port, h.homeId);
    },
  },
  {
    name: "configuration",
    title: "Configuration (Turtle)",
    description: `A configuration's graph as Turtle, the live one unless a version or option is named. Cut at ${TURTLE_MAX} characters; use find and describe for a large home.`,
    inputSchema: obj({ home: HOME, version: VERSION }, ["home"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const { id, turtle } = await graphOf(port, h.homeId, a.version);
      return { version: id, characters: turtle.length, cut: turtle.length > TURTLE_MAX, turtle: turtle.slice(0, TURTLE_MAX) };
    },
  },
  {
    name: "rooms",
    title: "Rooms and areas",
    description: "The rooms and areas of a home's twin, each with the level it is on.",
    inputSchema: obj({ home: HOME, version: VERSION }, ["home"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const { id, g } = await graphOf(port, h.homeId, a.version);
      return { version: id, rooms: rooms(g).map((r) => ({ ...r, iri: short(r.iri) })) };
    },
  },
  {
    name: "find",
    title: "Find in the twin",
    description: "Things in a home's twin by class (e.g. rec:Room, dhc:Circuit, or just Circuit), by words of their label, or by a predicate they carry. Gives their IRIs for describe.",
    inputSchema: obj({
      home: HOME, version: VERSION,
      type: { type: "string", description: "A class, prefixed (dhc:Circuit) or by its name (Circuit)." },
      text: { type: "string", description: "Words that must all be in the label or IRI." },
      predicate: { type: "string", description: "A predicate the thing carries, e.g. rec:isPartOf." },
      limit: { type: "integer", minimum: 1, maximum: 200 },
    }, ["home"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const { id, g } = await graphOf(port, h.homeId, a.version);
      const r = find(g, { type: a.type as string, text: a.text as string, predicate: a.predicate as string, limit: a.limit as number });
      return { version: id, total: r.total, things: r.things.map((t) => ({ ...t, iri: short(t.iri) })) };
    },
  },
  {
    name: "describe",
    title: "Describe a thing",
    description: "Everything the twin says about one IRI, and everything that points at it: its types, label, properties and links.",
    inputSchema: obj({ home: HOME, version: VERSION, iri: { type: "string", description: "The thing's IRI, as find gave it." } }, ["home", "iri"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const { id, g } = await graphOf(port, h.homeId, a.version);
      return { version: id, ...describe(g, str(a.iri, "The IRI")) };
    },
  },
  {
    name: "concept",
    title: "What a class means",
    description: "A class of the DHC ontology (dhc, rec): its label, definition, superclasses, subclasses, design view and properties. Search by name, label or prefixed IRI.",
    inputSchema: obj({ name: { type: "string", description: "e.g. Room, dhc:Circuit, Kitchen" } }, ["name"]),
    annotations: READ,
    async run(a) {
      return conceptsFor(str(a.name, "The class"));
    },
  },
  {
    name: "devices",
    title: "Devices of a home",
    description: "The devices recorded in a home's inventory: article, serial number, place, state.",
    inputSchema: obj({ home: HOME }, ["home"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      return op(port, "inventory", "units", { homeId: h.homeId });
    },
  },
  {
    name: "places",
    title: "Places of a home",
    description: "A home's places in the inventory: its rooms and areas, and the cabinets, shelves and boxes in them, with their ids for put_in.",
    inputSchema: obj({ home: HOME }, ["home"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      return op(port, "inventory", "boxes", { homeId: h.homeId });
    },
  },
  {
    name: "articles",
    title: "Catalogue",
    description: "The catalogue of the home's organisation: the device articles every home of it shares. Optional search words.",
    inputSchema: obj({ home: HOME, q: { type: "string" } }, ["home"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      return op(port, "inventory", "articles", { homeId: h.homeId, q: a.q ?? "" });
    },
  },
  {
    name: "resolve_code",
    title: "What is this label",
    description: "What a DHC label's code (e.g. K7Q2M9, or the URL in its QR) stands for: a device, a place or an article.",
    inputSchema: obj({ code: { type: "string" } }, ["code"]),
    annotations: READ,
    async run(a, port) {
      const orgs = await myOrgs(port);
      const home = orgs.flatMap((o) => o.homes)[0];
      if (!home) throw new Error("You have no home yet.");
      return op(port, "inventory", "resolve", { homeId: home.homeId, code: str(a.code, "The code") });
    },
  },

  /* -- changes: shown first, done after a yes ------------------------------ */
  {
    name: "add_device",
    title: "Add a device",
    description: "CHANGES the inventory: records one device of an article in a home, with its serial number, optionally in a place. For the home's owners and its organisation's admins.",
    inputSchema: obj({ home: HOME, articleId: { type: "string" }, serial: { type: "string" }, placeId: { type: "string", description: "A place's id from places." } }, ["home", "articleId", "serial"]),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(a, port) {
      const h = await homeOf(port, a.home);
      return op(port, "changeInventory", "receive", {
        homeId: h.homeId, articleId: str(a.articleId, "The article"),
        units: [{ serial: str(a.serial, "The serial number") }], ...(a.placeId ? { boxId: String(a.placeId) } : {}),
      });
    },
  },
  {
    name: "put_in",
    title: "Put a device in a place",
    description: "CHANGES the inventory: puts a device in a room, an area or a cabinet of the home.",
    inputSchema: obj({ home: HOME, deviceId: { type: "string" }, placeId: { type: "string" } }, ["home", "deviceId", "placeId"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(a, port) {
      const h = await homeOf(port, a.home);
      return op(port, "changeInventory", "checkIn", { homeId: h.homeId, boxId: str(a.placeId, "The place"), unitId: str(a.deviceId, "The device") });
    },
  },
  {
    name: "take_out",
    title: "Take a device out",
    description: "CHANGES the inventory: takes a device out of its place (it stays in the home, without a place).",
    inputSchema: obj({ home: HOME, deviceId: { type: "string" }, placeId: { type: "string" } }, ["home", "deviceId", "placeId"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(a, port) {
      const h = await homeOf(port, a.home);
      return op(port, "changeInventory", "checkOut", { homeId: h.homeId, boxId: str(a.placeId, "The place"), unitId: str(a.deviceId, "The device") });
    },
  },
  {
    name: "link_devices",
    title: "Link two devices",
    description: "CHANGES the inventory: says that one device powers, connects or serves another.",
    inputSchema: obj({
      home: HOME, from: { type: "string" }, to: { type: "string" },
      rel: { type: "string", enum: ["powers", "connects", "serves"] }, note: { type: "string" },
    }, ["home", "from", "to", "rel"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(a, port) {
      const h = await homeOf(port, a.home);
      return op(port, "changeInventory", "linkUnit", { homeId: h.homeId, from: str(a.from, "The first device"), to: str(a.to, "The second device"), rel: a.rel, ...(a.note ? { note: String(a.note) } : {}) });
    },
  },
  {
    name: "spaces",
    title: "A home's spaces",
    description: "The home's site, buildings, outdoor areas, levels, rooms and zones as a tree, with what each space contains (devices, points) and the rooms not on a level yet. Use it before changing spaces: it gives each space's id. Every room, zone and outdoor area has a number, <floor>.<running number> (0.3; outside is floor 0): name a space to the person with it, and take it when they name one by it.",
    inputSchema: obj({ home: HOME, version: VERSION }, ["home"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const s = await spacesOf(port, h.homeId, a.version);
      return { version: s.id, kind: s.kind, ...shownTree(s.tree), mayAddAtTheTop: s.top.map((c) => c.cls) };
    },
  },
  {
    name: "cadastre",
    title: "The official cadastre around a home",
    description: "For homes in France: the cadastral parcels (number, registered area) and building outlines around the home (its own plot once it has one, else its stored address), read live from the French state's open services (the place is sent there). parcel looks around one parcel of the commune instead. Nothing is changed; import_cadastre takes the chosen ones over. The address base may place a rural address badly: let the person confirm which parcels are theirs, never assume it.",
    inputSchema: obj({
      home: HOME, version: VERSION, address: { type: "string", description: "Another address; the home's own when left out." },
      parcel: { type: "string", description: "Section and number, e.g. AB 123." }, radius: { type: "number", description: "Metres around it, 30 to 300 (75)." },
    }, ["home"]),
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const f = unwrap((await port.gql<{ homeCadastre: unknown }>(Q.cadastre, {
        homeId: h.homeId, id: typeof a.version === "string" && a.version.trim() ? a.version.trim() : null,
        query: JSON.stringify({ address: a.address, parcel: a.parcel, radius: a.radius }),
      })).homeCadastre) as Found;
      // the coordinates stay here: import_cadastre reads them from the source itself
      return {
        place: { label: f.place.label, score: f.place.score }, radius: f.radius, source: f.credit, ...(f.cut ? { note: "There is more here than one answer holds: use a smaller radius." } : {}),
        ...(f.prefixes ? { sameNumber: `The commune has this number under the prefixes ${f.prefixes.join(", ")}; the nearest is shown. Put the prefix first for another, e.g. ${f.prefixes[1]} AB 123.` } : {}),
        parcels: f.parcels.map(({ outlines: _o, ref, ...p }) => ({ parcel: ref, ...p })), buildings: f.buildings.map(({ outline: _o, ...b }) => b),
      };
    },
  },
  {
    name: "import_cadastre",
    title: "Take parcels and outlines from the cadastre",
    description: "CHANGES a planning option, never the live configuration: puts the chosen parcels on the home's site plan, and building outlines on its buildings. Name them as cadastre lists them, after the person confirmed which are theirs; the coordinates are read from the cadastre again, so never pass any. To take a parcel off again: change_spaces with {op: removeParcel, iri} (its iri is in spaces).",
    inputSchema: obj({
      home: HOME, option: OPTION, parcels: { type: "array", items: { type: "string" }, description: "Parcels, as cadastre gives them." },
      buildings: { type: "array", items: obj({
        id: { type: "string", description: "The outline, as cadastre gives it (batiment.…)." }, building: { type: "string", description: "The home's building it is (id or name); a new building when left out." },
        type: { type: "string", description: "A new building's type, e.g. dhc:Barn (dhc:Outbuilding)." }, name: { type: "string", description: "A new building's name." },
      }, ["id"]) },
    }, ["home"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const t = (await spacesOf(port, h.homeId, a.option)).tree;
      const buildings = ((a.buildings as Array<Record<string, unknown>>) ?? []).map((b) => ({
        id: str(b.id, "The outline"), ...(b.building ? { building: spaceIn(t, b.building, "The building") } : {}), ...(b.type ? { cls: String(b.type) } : {}), ...(b.name ? { label: String(b.name) } : {}),
      }));
      return changedSpaces(port, unwrap((await port.gql<{ importHomeCadastre: unknown }>(Q.importCadastre, {
        homeId: h.homeId, option: typeof a.option === "string" && a.option.trim() ? a.option.trim() : null, pick: JSON.stringify({ parcels: a.parcels ?? [], buildings }), label: "Cadastre",
      })).importHomeCadastre));
    },
  },
  {
    name: "spatial_types",
    title: "What may go where",
    description: "The types of space that may be added under a space (or at the top), from the DHC ontology, with their names in English, German and French and their fields. Only these may be added: a home holds buildings (houses and outbuildings such as a garden shed, greenhouse or pool house) and outdoor areas, a building levels, a level rooms, a room its zones (rec:Zone: a part set aside for a use, without walls of its own, such as a workshop corner in a large basement; a zone may also go on a level and span several of its rooms), and an outdoor area its zones (outdoor areas inside it: a permaculture garden's beds, pond and compost area, a pool area's pool).",
    inputSchema: obj({ home: HOME, version: VERSION, under: { type: "string", description: "A space's id or name; the top when left out." } }, ["home"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const s = await spacesOf(port, h.homeId, a.version);
      const under = a.under ? spaceIn(s.tree, a.under, "under") : undefined;
      return { under: under ?? "the top", types: choices(s.tree, under) };
    },
  },
  {
    name: "add_space",
    title: "Add a space",
    description: "CHANGES a planning option, never the live configuration: adds a building or outdoor area to the home, a level to a building, a room to a level, a zone (rec:Zone) to a room or a level, or a zone (an outdoor area) to an outdoor area. What has its own walls is a room; several uses inside the same walls are one room with zones. type is one spatial_types offers there.",
    inputSchema: obj({
      home: HOME, option: OPTION, parent: { type: "string", description: "The space it goes in (id or name); none only for the home's site itself." },
      type: { type: "string", description: "e.g. rec:Level, dhc:Kitchen, rec:Bedroom, dhc:Garden" }, name: { type: "string" }, fields: SPACE_FIELDS,
    }, ["home", "type", "name"]),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const t = (await spacesOf(port, h.homeId, a.option)).tree;
      const op: Op = { op: "add", cls: str(a.type, "The type"), label: str(a.name, "The name"), ...(a.parent ? { parent: spaceIn(t, a.parent, "The parent") } : {}),
        ...(a.fields ? { fields: a.fields as Record<string, never> } : {}) };
      return changeSpacesOf(port, h.homeId, a.option, [op]);
    },
  },
  {
    name: "change_space",
    title: "Change a space",
    description: "CHANGES a planning option: renames a space, changes its type (to another of the same kind; a zone given a room type gets walls: it becomes a room on its level and keeps its name, outline and devices, so check the outline of the room it was in), moves it into another space, or sets its fields. Only what is given changes.",
    inputSchema: obj({
      home: HOME, option: OPTION, space: { type: "string", description: "Its id or name." },
      name: { type: "string" }, type: { type: "string" }, parent: { type: "string", description: "Where it moves to (id or name)." }, fields: SPACE_FIELDS,
    }, ["home", "space"]),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const t = (await spacesOf(port, h.homeId, a.option)).tree;
      const iri = spaceIn(t, a.space);
      const ops: Op[] = [];
      if (a.name) ops.push({ op: "rename", iri, label: str(a.name, "The name") });
      if (a.type) ops.push({ op: "retype", iri, cls: str(a.type, "The type") });
      if (a.parent) ops.push({ op: "move", iri, parent: spaceIn(t, a.parent, "The parent") });
      if (a.fields) ops.push({ op: "set", iri, fields: a.fields as Record<string, never> });
      if (!ops.length) throw new Error("Say what changes: name, type, parent or fields.");
      return changeSpacesOf(port, h.homeId, a.option, ops);
    },
  },
  {
    name: "remove_space",
    title: "Remove a space",
    description: "CHANGES a planning option: removes an empty space. One that still holds spaces, or that devices or points are in, is refused and says which.",
    inputSchema: obj({ home: HOME, option: OPTION, space: { type: "string", description: "Its id or name." } }, ["home", "space"]),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const t = (await spacesOf(port, h.homeId, a.option)).tree;
      return changeSpacesOf(port, h.homeId, a.option, [{ op: "remove", iri: spaceIn(t, a.space) }]);
    },
  },
  {
    name: "change_spaces",
    title: "Change many spaces at once",
    description: "CHANGES a planning option, all or nothing: a list of changes, e.g. a whole house from a description, or a suggestion spaces offered. Each is {op: add|set|rename|number|retype|move|remove|geometry|span|place, …} (number {iri, code: \"0.4\"} gives a space another number on its floor, and the one that had it this one's; new spaces get the next number by themselves; span {iri, rooms:[…]} says which rooms of its level a zone on that level spans; place {iri, at:[x,y]} draws a device or point on its room's plan; addOpening {room, cls: rec:Door|rec:Window, at:[x,y], width} puts a door or window in the room's nearest wall, moveOpening {iri, at?, width?}, removeOpening {iri}; removeParcel {iri} takes a cadastral parcel off; all in metres); an add may carry ref: \"x\" and a later parent \"$x\" names what it made. Spaces are named by their IRI from spaces.",
    inputSchema: obj({
      home: HOME, option: OPTION, label: { type: "string", description: "A new option's name." },
      changes: { type: "array", items: { type: "object" }, description: "e.g. [{op:\"add\", parent:\"<building IRI>\", cls:\"rec:Level\", label:\"Ground floor\", fields:{\"dhc:levelNumber\":0}, ref:\"eg\"}, {op:\"add\", parent:\"$eg\", cls:\"dhc:Kitchen\", label:\"Kitchen\"}]" },
    }, ["home", "changes"]),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(a, port) {
      const h = await homeOf(port, a.home);
      if (!Array.isArray(a.changes) || !a.changes.length) throw new Error("changes is a list of changes.");
      return changeSpacesOf(port, h.homeId, a.option, a.changes as Op[], a.label);
    },
  },
  {
    name: "boards",
    title: "A home's distribution boards",
    description: "The home's boards (the main board, sub-boards fed by a circuit, the German meter cabinet), what sits on each in rows and slots (RCDs, breakers, devices), every circuit with its RCD and what hangs on it (end points), the devices in the rooms (lights, sockets, sensors, appliances, network devices, with their functions and circuit), and the findings: the norm of the home's country as errors (NF C 15-100 in France, RGIE in Belgium, VDE 0100 / DIN 18015 in Germany; illustrative where marked unverified) and DHC's house rules (its practice, versioned: spare modules, a surge protector per board, circuits per RCD and per board, lighting on more than one RCD) as warnings with the practice version. Use it before changing a board: it gives each item's id.",
    inputSchema: obj({ home: HOME, version: VERSION }, ["home"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const r = await boardsOf(port, h.homeId, a.version);
      return { version: r.id, kind: r.kind, country: r.country, edition: r.edition, ...shownBoards(r) };
    },
  },
  {
    name: "board_types",
    title: "What a board may hold, and its templates",
    description: "The circuit types, board devices, RCD types and sensitivities, trip curves, end-point kinds, meter cabinet fields and catalogue classes change_board takes; the functions (room → function → device type, three levels, each type with its class, symbol and the circuit types it suits) change_devices takes; and the board templates of the home's norm edition (T1–T6 in France, DIN 18015 equipment levels in Germany, RGIE in Belgium) for apply_template. A template in a DHC template pack names its pack and is locked for whoever is not in DHC Professional.",
    inputSchema: obj({ home: HOME }, ["home"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      return (await boardsOf(port, h.homeId, null, true)).types;
    },
  },
  {
    name: "change_board",
    title: "Change the boards",
    description: "CHANGES a planning option, never the live configuration, all or nothing: a list of changes to the home's boards. Each is {op, …}: addBoard {label, rows, modulesPerRow, room?}, addSubBoard {parent, label, rows, modulesPerRow, feed:{rating, section, phase}} (fed by a new circuit on parent), addMeterCabinet {fields?}, setBoard {board, …}, addRcd {board, rating, sensitivity, type}, setRcd, addDevice {board, kind, label, rating?}, addCircuit {rcd, label, type, rating, section, phase?, curve? (B/C/D), appliance?}, setCircuit {circuit, …}, addEndpoint {circuit, device} (a device of the rooms on the circuit) or {circuit, kind (socket/light/switch/appliance/outlet), label, room?, function?} (a new point), moveEndpoint {item, circuit}, removeEndpoint {item}, moveCircuit {circuit, rcd}, place {item, row, slot}, remove {item}, assignArticle {item, seller, reference} (only an article sold in the home's country that fits the item), layout {boards?} (places every unplaced item). Items are named by their id from boards; an op may carry ref:\"x\" and a later one name \"$x\".",
    inputSchema: obj({
      home: HOME, option: OPTION, label: { type: "string", description: "A new option's name." },
      changes: { type: "array", items: { type: "object" }, description: "e.g. [{op:\"addRcd\", board:\"board-ab12cd34\", rating:40, sensitivity:30, type:\"A\", ref:\"r\"}, {op:\"addCircuit\", rcd:\"$r\", label:\"Kitchen sockets\", type:\"socket\", rating:20, section:2.5}, {op:\"layout\"}]" },
    }, ["home", "changes"]),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(a, port) {
      const h = await homeOf(port, a.home);
      if (!Array.isArray(a.changes) || !a.changes.length) throw new Error("changes is a list of changes.");
      return changeBoardsOf(port, h.homeId, a.option, a.changes, a.label);
    },
  },
  {
    name: "change_devices",
    title: "Record the devices in the rooms",
    description: "CHANGES a planning option, never the live configuration, all or nothing: what is in each room and what it does — the as-is of a home (its baseline) or a design. Each change is {op, …}: addRoomDevice {label, room (a space's id from spaces), functions: [device type codes from board_types' functions, e.g. \"actuators/passive/light\", or \"other:<what it is>\"], notes?, barcode?, article?:{seller, reference}, unit?:{id, serial?} (the unit of the inventory it is, by its id from units; null unlinks), toVerify?, ref?}, setRoomDevice {device, …}, removeRoomDevice {device}; and to wire them, addEndpoint {circuit, device:\"$ref\"}. One device with several functions is one device with several codes. Brand, model and what was read off a photo go in notes; mark guesses toVerify. A device on a circuit type its function does not suit is kept and shown as a warning: record what is there.",
    inputSchema: obj({
      home: HOME, option: OPTION, label: { type: "string", description: "A new option's name, e.g. Baseline." },
      changes: { type: "array", items: { type: "object" }, description: "e.g. [{op:\"addRoomDevice\", label:\"Ceiling light\", room:\"room-ab12cd34\", functions:[\"actuators/passive/light\"], ref:\"l\"}, {op:\"addEndpoint\", circuit:\"circuit-xy98zw76\", device:\"$l\"}]" },
    }, ["home", "changes"]),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(a, port) {
      const h = await homeOf(port, a.home);
      if (!Array.isArray(a.changes) || !a.changes.length) throw new Error("changes is a list of changes.");
      const allowed = ["addRoomDevice", "setRoomDevice", "removeRoomDevice", "addEndpoint", "moveEndpoint", "removeEndpoint"];
      const bad = (a.changes as Array<{ op?: string }>).find((c) => !allowed.includes(String(c?.op)));
      if (bad) throw new Error(`${bad.op ?? "?"} is not a device change: ${allowed.join(", ")}. Boards change with change_board.`);
      return changeBoardsOf(port, h.homeId, a.option, a.changes, a.label);
    },
  },
  {
    name: "network",
    title: "A home's network",
    description: "The home's LAN from its configuration: subnet, DHCP range, the router (gateway), every network device with its room, IP, MAC, hostname, how it gets its address (reserved on the router, set on the device, or dynamic) and what it connects through (ethernet, WiFi, powerline); the cabinets (a rack with height units or a wall shelf) and what sits where; the findings (duplicates, addresses set on a device inside the DHCP range, reservations without a MAC or over the router's limit, infrastructure without a fixed address, no edge server); the reservations to enter on the router; suggested fixed addresses; and, when the home's devops edge has scanned the LAN, what it saw beside each device and what answered that the configuration lacks. Those are often personal phones and laptops: never add them unless the person says so.",
    inputSchema: obj({ home: HOME, version: VERSION }, ["home"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const r = await networkOf(port, h.homeId, a.version);
      return { version: r.id, kind: r.kind, ...shownNetwork(r) };
    },
  },
  {
    name: "change_network",
    title: "Change the network",
    description: "CHANGES a planning option, never the live configuration, all or nothing: the home's network and its cabinet. Each change is {op, …}: setNetwork {subnet? (\"192.168.1.0/24\"), dhcpStart?, dhcpEnd?}, setAddress {device, ip?, mac?, hostname?, addressing? (reserved | device | dynamic)} (null clears), leaveNetwork {device}, connect {device, to (its uplink), medium? (ethernet | wifi-2.4 | wifi-5 | wifi-6 | powerline)}, disconnect {device}, addCabinet {label, form (rack | shelf), size (height units or shelves), room?, ref?}, setCabinet {cabinet, label?, size?, room?}, removeCabinet {cabinet}, mount {device, cabinet, position (rack: lowest unit, 1 at the bottom; shelf: 1 at the top), height?}, unmount {device}, suggestAddresses {} (applies the suggested fixed addresses); and the device changes of change_devices (addRoomDevice …) to add a network device first. Devices and cabinets are named by their id from network; an op may carry ref:\"x\" and a later one name \"$x\". The router keeps reservations only when someone enters them on its page: give the person the list from network afterwards.",
    inputSchema: obj({
      home: HOME, option: OPTION, label: { type: "string", description: "A new option's name, e.g. Network." },
      changes: { type: "array", items: { type: "object" }, description: "e.g. [{op:\"addRoomDevice\", label:\"DHC edge server\", room:\"room-ab12cd34\", functions:[\"network/controlled/gateway\"], cls:\"brick:Server\", toVerify:true, ref:\"e\"}, {op:\"setAddress\", device:\"$e\", ip:\"192.168.1.4\", addressing:\"reserved\"}]" },
    }, ["home", "changes"]),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(a, port) {
      const h = await homeOf(port, a.home);
      if (!Array.isArray(a.changes) || !a.changes.length) throw new Error("changes is a list of changes.");
      const r = unwrap((await port.gql<{ changeHomeNetwork: unknown }>(Q.changeNetwork, {
        homeId: h.homeId, option: typeof a.option === "string" && a.option.trim() ? a.option.trim() : null, ops: JSON.stringify(a.changes),
        label: typeof a.label === "string" && a.label.trim() ? a.label.trim() : null,
      })).changeHomeNetwork) as NetAnswer;
      return {
        status: r.status, option: r.option, version: r.version, ...(r.problems?.length ? { problems: r.problems } : {}),
        ...(r.refs && Object.keys(r.refs).length ? { made: Object.fromEntries(Object.entries(r.refs).map(([k, v]) => [k, idOf(v)])) } : {}),
        ...shownNetwork(r),
        next: r.status === "ok" ? `The option ${r.option} holds it; nothing is live yet. ${approve(port)} Reservations still have to be entered on the router.` : undefined,
      };
    },
  },
  {
    name: "capture_inbox",
    title: "Walks recorded on a phone",
    description: "The home's walks: what a person recorded on their phone going through the house (room → function → device, or the space itself; notes, photos, short videos) to make the home's baseline, its as-is; on a design walk, what they would like to change. Handed-in walks wait here for you: read one with capture_draft, comment, then baseline_from_capture (for a design walk: propose its wishes in a planning option, then wishes_taken). Open walks are still being recorded; taken ones went into an option.",
    inputSchema: obj({ home: HOME, all: { type: "boolean", description: "Also the open, taken and done walks." } }, ["home"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const { walks } = await captureOf<{ walks: Walk[] }>(port, h.homeId, "links");
      const shown = a.all ? walks : walks.filter((w) => w.status === "submitted");
      return {
        walks: shown.map((w) => ({ id: w.id, name: w.label, step: w.stage ?? "observe", status: w.status, things: w.entries, by: w.createdBy, handedIn: w.submittedAt ?? null, option: w.option ?? null })),
        ...(shown.length ? {} : { note: a.all ? "No walks yet." : `Nothing handed in. ${walks.filter((w) => w.status === "open").length} walk(s) are still being recorded.` }),
      };
    },
  },
  {
    name: "capture_draft",
    title: "Read a walk",
    description: "A walk's entries — each thing seen: its room (existing, or new with its floor), its functions (device type codes, or other with words), the device (registered, or new), notes, barcode, photos, videos — and the comments. An entry of kind space is the space itself: its pictures, its size in metres as measured by the person, and notes (measure, on older walks: the size only). An entry of kind wish is not there: it is what the person would like to add, change, move or remove. Shows the first photos' thumbnails, and stills of the videos; read a photo in full with vault_image (a nameplate, a label). Then comment on what is missing or unclear, and make the baseline.",
    inputSchema: obj({ home: HOME, walk: WALK, photos: { type: "number", description: "How many thumbnails to show (0–12, default 6)." } }, ["home", "walk"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const d = await captureOf<Draft & { walk: Walk }>(port, h.homeId, "draft", { id: str(a.walk, "The walk") });
      const n = Math.max(0, Math.min(12, a.photos === undefined ? 6 : Number(a.photos) || 0));
      const images: NonNullable<Images["images"]> = [];
      for (const e of d.entries) {
        for (const sha of [...e.photos, ...(e.videos ?? [])]) {
          if (images.length >= n) break;
          const p = await captureOf<{ thumb: { data: string; mimeType: string } | null }>(port, h.homeId, "photo", { sha256: sha, size: "thumb" }).catch(() => null);
          if (p?.thumb) images.push({ ...p.thumb, caption: `${e.id}: ${e.device.label || (e.kind === "wish" ? "wish" : "the space itself")} in ${e.room.label} — ${e.videos?.includes(sha) ? "stills of video" : "photo"} ${sha}` });
        }
      }
      return {
        walk: { id: d.walk.id, name: d.walk.label, step: d.walk.stage ?? "observe", status: d.walk.status, handedIn: d.walk.submittedAt ?? null, roomsFrom: d.walk.source ?? "live" },
        entries: d.entries.map((e) => ({ id: e.id, ...(e.kind ? { kind: e.kind } : {}), room: e.room, ...(e.measures ? { metres: e.measures } : {}), ...(e.want ? { want: e.want } : {}),
          ...(e.functions.length ? { functions: e.functions } : {}), ...(e.device.label || e.device.iri ? { device: e.device } : {}), ...(e.notes ? { notes: e.notes } : {}),
          ...(e.barcode ? { barcode: e.barcode } : {}), photos: e.photos, ...(e.videos ? { videos: e.videos } : {}), ...(e.comments?.length ? { comments: e.comments } : {}) })),
        comments: d.comments, images,
        next: d.walk.status !== "submitted" ? undefined : d.walk.stage === "design"
          ? "These are wishes, not what is there. Talk them through, propose them in a planning option (change_spaces, change_devices) after the person's yes, then wishes_taken. Keep what has no place in the configuration yet as a comment."
          : "This is the as-is. First say where the walk and the twin differ (spaces, devices): what is there and not recorded, what is recorded and not there or elsewhere. A thing the ontology has no term for: look with concept, then offer propose_terms. Comment on what is unclear (comment_capture), then baseline_from_capture with what you add. Spaces: compare their pictures and measurements with the plan (spaces) and put what differs in as spaces ops."
      };
    },
  },
  {
    name: "vault_image",
    title: "Look at a photo",
    description: "A photo of the home's vault, by its SHA-256 (from capture_draft): the thumbnail, or the full photo to read a nameplate, a type label or a barcode. Of a video, always its stills in one picture: say that you did not see it move, and ask for a photo of what is too small. Say what you read; put it in the baseline's notes and mark guesses toVerify.",
    inputSchema: obj({ home: HOME, sha256: { type: "string" }, size: { type: "string", enum: ["thumb", "full"], description: "Default full." } }, ["home", "sha256"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const sha256 = str(a.sha256, "The photo");
      if (a.size === "thumb") {
        const p = await captureOf<{ name: string; thumb: { data: string; mimeType: string } | null }>(port, h.homeId, "photo", { sha256, size: "thumb" });
        if (!p.thumb) return { name: p.name, note: "No thumbnail; of a photo, ask for size full. A video without stills can only be watched on the site." };
        return { name: p.name, images: [p.thumb] };
      }
      const p = await captureOf<{ name: string; kind?: string; url: string; size: number }>(port, h.homeId, "photo", { sha256, size: "full" });
      if (p.kind === "video") {
        const s = await captureOf<{ thumb: { data: string; mimeType: string } | null }>(port, h.homeId, "photo", { sha256, size: "thumb" });
        return { name: p.name, bytes: p.size, note: s.thumb ? "Stills of a video, from its start to its end." : "A video without stills: it can only be watched on the site.", ...(s.thumb ? { images: [s.thumb] } : {}) };
      }
      return { name: p.name, bytes: p.size, images: [await port.bytes(p.url, PHOTO_MAX)] };
    },
  },
  {
    name: "comment_capture",
    title: "Comment on a walk",
    description: "CHANGES a walk's comments, nothing else: adds a comment to a walk, or to one of its entries: what is missing (a smoke detector in a bedroom, the RCD's type), what you read from a photo, what you will assume. The person sees it on the site.",
    inputSchema: obj({ home: HOME, walk: WALK, entry: { type: "string", description: "An entry's id (e-…); left out: the walk as a whole." }, text: { type: "string" } }, ["home", "walk", "text"]),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(a, port) {
      const h = await homeOf(port, a.home);
      return changeCaptureOf(port, h.homeId, "comment", { id: str(a.walk, "The walk"), text: str(a.text, "The comment"), ...(a.entry ? { entry: String(a.entry) } : {}) });
    },
  },
  {
    name: "baseline_from_capture",
    title: "Make the baseline from a walk",
    description: "CHANGES a planning option, never the live configuration: writes a handed-in walk as the home's baseline (its as-is, to modernise from) — the new rooms on their levels, every thing seen as a device in its room with its functions, notes and barcode — plus what you add: spaces (spatial ops first, e.g. a missing level; name it in levelFor) — also the sizes of the spaces recorded —, devices (addRoomDevice / setRoomDevice, missing parts, brand and model read from the photos in notes, guesses toVerify) and end points (addEndpoint on circuits, when the boards are known). The option is marked as a baseline; the walk becomes taken. Show the person what you will add first. Making it live is the person's step, on the site.",
    inputSchema: obj({
      home: HOME, walk: WALK, option: { type: "string", description: "The open option to write into. Left out: the option the walk read its rooms from (roomsFrom), else a new baseline option from the live configuration." }, label: { type: "string", description: "A new option's name; default Baseline: <walk>." },
      skip: { type: "array", items: { type: "string" }, description: "Entry ids to leave out (doubles, mistakes)." },
      levelFor: { type: "object", additionalProperties: { type: "string" }, description: "A new room's name → the level it is on (an id from spaces), for rooms recorded without one." },
      spaces: { type: "array", items: { type: "object" }, description: "Spatial ops to apply first (as change_spaces)." },
      add: { type: "array", items: { type: "object" }, description: "Device and end-point ops to add after the walk's (as change_devices)." },
    }, ["home", "walk"]),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const id = str(a.walk, "The walk");
      const d = await captureOf<Draft & { walk: Walk }>(port, h.homeId, "draft", { id });
      if (d.walk.status !== "submitted") throw new Error(`${id} is ${d.walk.status}; only a handed-in walk becomes a baseline.`);
      if (d.walk.stage === "design") throw new Error(`${id} holds wishes, not what is there; propose them in a planning option, then wishes_taken.`);
      // into the option the walk read its rooms from, unless another is named
      let option = typeof a.option === "string" && a.option.trim() ? a.option.trim() : "";
      if (!option && d.walk.source) {
        const v = (await port.gql<{ homeConfigurations: { options: Array<{ id: string; status: string }> } }>(Q.overview, { homeId: h.homeId })).homeConfigurations;
        if (v.options.some((o) => o.id === d.walk.source && o.status === "open")) option = d.walk.source;
      }
      const before = await boardsOf(port, h.homeId, option || null);
      const existing = Object.fromEntries((before.devices ?? []).map((x) => [String(x.iri), { functions: (x.functions as string[]) ?? [], notes: x.notes as string | undefined }]));
      const levelFor = Object.fromEntries(Object.entries((a.levelFor ?? {}) as Record<string, string>).map(([k, v]) => [k, String(v)]));
      // a level named by its id: the full IRI, as the walk holds them
      const site = `https://digitalhome.cloud/instance/${h.homeId}/`;
      for (const [k, v] of Object.entries(levelFor)) if (!v.startsWith("http")) levelFor[k] = `${site}level/${v}`;
      const ops = baselineOps(d, { skip: (a.skip as string[]) ?? [], levelFor, existing });
      if (ops.problems.length) return { status: "invalid", problems: ops.problems, note: "Nothing was written." };
      const label = typeof a.label === "string" && a.label.trim() ? a.label.trim() : `Baseline: ${d.walk.label}`.slice(0, 80);
      let made: Record<string, string> = {};
      const spaceOps = [...((a.spaces as Op[]) ?? []), ...(ops.spaces as Op[])];
      const added = (a.add as Array<Record<string, unknown>>) ?? [];
      if (!spaceOps.length && !ops.devices.length && !added.length) {
        return { status: "invalid", problems: [ops.seen.length ? "This walk only holds the spaces themselves; put what you take from them into their rooms as spaces ops." : "There is nothing to write."], note: "Nothing was written." };
      }
      let wrote: Record<string, unknown> = {};
      if (spaceOps.length) {
        const r = await changeSpacesOf(port, h.homeId, option || null, spaceOps, label, "baseline");
        if (r.status !== "ok") return { ...r, note: "Nothing was written." };
        option = r.option; made = r.refs; wrote = r;
      }
      const devOps = [...withRooms(ops.devices, made), ...added];
      // the spaces themselves only: there are no devices to write
      const r = devOps.length ? await changeBoardsOf(port, h.homeId, option || null, devOps, label, "baseline") : { status: "ok", option, findings: wrote.findings, next: wrote.next };
      if (r.status !== "ok") return { ...r, note: spaceOps.length ? `The new rooms are in ${option}; the devices were refused, so nothing else was written.` : "Nothing was written." };
      await changeCaptureOf(port, h.homeId, "status", { id, status: "taken", option: r.option });
      return {
        status: "ok", option: r.option, walk: id, rooms: ops.spaces.length, devices: ops.devices.length + added.length,
        ...(ops.seen.length ? { seen: withRooms(ops.seen, made).map((m) => ({ ...m, room: idOf(m.room) })), seenNote: "The spaces themselves, sizes in metres, not written by this step: put what differs into the rooms with spaces ops or change_spaces, unless you did." } : {}),
        findings: r.findings, next: r.next,
      };
    },
  },
  {
    name: "wishes_taken",
    title: "A design walk's wishes are in an option",
    description: "CHANGES a walk's status, nothing else: says that the wishes of a handed-in design walk are now in this planning option. Call it after you proposed them there with the person's yes.",
    inputSchema: obj({ home: HOME, walk: WALK, option: { type: "string", description: "The open option that holds them." } }, ["home", "walk", "option"]),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const id = str(a.walk, "The walk");
      const option = str(a.option, "The option");
      const { walks } = await captureOf<{ walks: Walk[] }>(port, h.homeId, "links");
      if (walks.find((w) => w.id === id)?.stage !== "design") throw new Error(`${id} is no design walk of this home.`);
      const v = (await port.gql<{ homeConfigurations: { options: Array<{ id: string; status: string }> } }>(Q.overview, { homeId: h.homeId })).homeConfigurations;
      if (!v.options.some((o) => o.id === option && o.status === "open")) throw new Error(`${option} is no open option of this home.`);
      return changeCaptureOf(port, h.homeId, "status", { id, status: "taken", option });
    },
  },
  {
    name: "apply_template",
    title: "Start the boards from a template",
    description: "CHANGES a planning option: builds a board template of the home's norm edition (board_types lists them) — the main board, its RCDs and circuits, sub-boards with their feeds, the meter cabinet — and lays it out row by row. Onto an existing board when board is given. Templates marked unverified are drafts; say so to the person.",
    inputSchema: obj({
      home: HOME, option: OPTION, template: { type: "string", description: "Its id, e.g. t3, house-aw1." },
      board: { type: "string", description: "An existing board's id to build onto; a new main board when left out." },
      room: { type: "string", description: "The room the new main board goes in (its id from spaces), e.g. the technical room (GTL) NF C 15-100 asks for." },
      label: { type: "string", description: "A new option's name." },
    }, ["home", "template"]),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(a, port) {
      const h = await homeOf(port, a.home);
      return changeBoardsOf(port, h.homeId, a.option, [{ op: "fromTemplate", template: str(a.template, "The template"), ...(a.board ? { board: String(a.board) } : {}), ...(a.room ? { room: String(a.room) } : {}) }], a.label);
    },
  },
  {
    name: "scenarios",
    title: "To-be scenarios",
    description: "The home's to-be scenarios: planning options made from a template on top of the as-is, in rounds (A1, B1, then A2 …), with which as-is each is built on, whether that as-is has moved on since (behind), and the person's verdict. With start: what a new one can be made from: the as-is, the board templates of the home's norm edition, the rooms, and the outside areas.",
    inputSchema: obj({ home: HOME, start: { type: "boolean", description: "Also say what a new scenario can be made from." } }, ["home"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const read = async (op: string) => unwrap((await port.gql<{ homeScenarios: unknown }>(Q.scenarios, { homeId: h.homeId, op, args: "{}" })).homeScenarios) as Record<string, unknown>;
      return { ...(await read("list")), ...(a.start === true ? { start: await read("start") } : {}) };
    },
  },
  {
    name: "compare_scenarios",
    title: "Compare two scenarios",
    description: "Two scenarios side by side, or one against its as-is: size of the boards, cost of what is new (the home's own prices and the person's labour estimates in euros; lines without a price are counted as missing, never as zero), building work against the as-is, findings of the electrical rules, the wishes of the Design walks met or not, and what differs between the two. Say what is missing or unverified; do not pick the winner for the person.",
    inputSchema: obj({ home: HOME, a: { type: "string", description: "A scenario's id, from scenarios." }, b: { type: "string", description: "The other one. Left out: a against its as-is only." } }, ["home", "a"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      return unwrap((await port.gql<{ homeScenarios: unknown }>(Q.scenarios, { homeId: h.homeId, op: "compare", args: JSON.stringify({ a: str(a.a, "The first scenario"), ...(a.b ? { b: String(a.b) } : {}) }) })).homeScenarios);
    },
  },
  {
    name: "change_scenario",
    title: "Make or change a scenario",
    description: "CHANGES scenarios, which are planning options: never the as-is, never the live configuration. change is one of: create {template, room?, outside: none|rcd|subboard (own 30 mA RCD on the main board, or a sub-board), areas: [outside area ids], pump, gate, surge, series?}; copy {option, next: true for the next round} to try a variant; update {option} brings it onto the as-is of today, and says what could not be carried over; labour {option, lines: [{label, amount}]} (the person's estimates in euros, the whole list); price {key, amount} (a cost line's price, from compare_scenarios; only what the person or a source they name says); wish {option, wish, met}. Afterwards edit a scenario like any option: change_board, change_devices, change_spaces. Which one is kept is decided on the site.",
    inputSchema: obj({
      home: HOME, change: { type: "string", enum: ["create", "copy", "update", "labour", "price", "wish"] },
      details: { type: "object", description: "The fields of that change, e.g. {template:\"t4\", outside:\"rcd\", areas:[\"outdoor-ab12cd34\"], pump:true}", additionalProperties: true },
    }, ["home", "change", "details"]),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const r = unwrap((await port.gql<{ changeHomeScenarios: unknown }>(Q.changeScenarios, { homeId: h.homeId, op: str(a.change, "The change"), args: JSON.stringify(a.details ?? {}) })).changeHomeScenarios) as Record<string, unknown>;
      return { ...r, next: r.status === "ok" ? `Nothing is live. The person compares and decides on the site: ${port.site.replace(/\/?$/, "/")}scenarios/` : undefined };
    },
  },
  {
    name: "catalogue_search",
    title: "Find articles for a board",
    description: "Articles of the sellers' electrical catalogues on offer in the home's country: circuit breakers, RCDs, RCBOs, surge protectors, isolators, contactors, enclosures, meter cabinets, comb busbars. Filter by poles (1P+N, 2P, 3P+N, 4P), rating (A), curve (B/C/D), sensitivity (mA), rcdType, rows and modulesPerRow (an enclosure at least that big), sellers. Proposed articles are never offered; unverified ones say so.",
    inputSchema: obj({
      home: HOME, cls: { type: "string", enum: ["MiniatureCircuitBreaker", "RCD", "RCBO", "SurgeProtector", "IsolatorSwitch", "Contactor", "Enclosure", "MeterCabinet", "CombBusbar"] },
      poles: { type: "array", items: { type: "string" } }, rating: { type: "number" }, curve: { type: "string" }, sensitivity: { type: "number" },
      rcdType: { type: "array", items: { type: "string" } }, rows: { type: "number" }, modulesPerRow: { type: "number" },
      sellers: { type: "array", items: { type: "string" } }, limit: { type: "number" },
    }, ["home", "cls"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const { home: _h, ...query } = a;
      return unwrap((await port.gql<{ boardCatalogue: unknown }>(Q.catalogue, { homeId: h.homeId, query: JSON.stringify(query) })).boardCatalogue);
    },
  },
  {
    name: "bom",
    title: "Bill of materials",
    description: "A bill of materials for the home's boards: each enclosure and item with an article on offer in the home's country, from the sellers named (all when none), keeping a board on one mounting system. DHC's preferred articles are chosen first. An article already assigned is kept when it fits; one not sold in the country is replaced by an equivalent of DHC's practice when there is one (equivalentOf names it); what finds none is listed with why.",
    inputSchema: obj({ home: HOME, version: VERSION, sellers: { type: "array", items: { type: "string" } } }, ["home"]),
    annotations: READ,
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const id = typeof a.version === "string" && a.version.trim() ? a.version.trim() : null;
      return unwrap((await port.gql<{ homeBoardBom: unknown }>(Q.bom, { homeId: h.homeId, id, sellers: Array.isArray(a.sellers) ? a.sellers.map(String) : null })).homeBoardBom);
    },
  },
  {
    name: "propose_terms",
    title: "Propose new terms for the ontology",
    description: "CHANGES the list of proposals to the ontology, never the ontology itself: sends a PROPOSAL of new dhc: terms (classes, properties, individuals) to the people who keep it, who add them after review. Use it only when the ontology lacks a term the person needs (look first with concept). The Turtle declares new dhc: terms only, each with an rdf:type, an English rdfs:label (German and French labels welcome), a class with rdfs:subClassOf an existing class, a property with rdfs:range. Show the person the terms and why, and send only after their yes. For modelers, professional plans and admins.",
    inputSchema: obj({
      turtle: { type: "string", description: "Turtle with @prefix lines (dhc: <https://digitalhome.cloud/ontology#>, rdfs:, owl:, xsd:, rec: …), about new dhc: terms only." },
      why: { type: "string", description: "What the person needs these terms for, in a few sentences." },
    }, ["turtle", "why"]),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(a, port) {
      const r = unwrap((await port.gql<{ proposeTerms: unknown }>(Q.proposeTerms, { turtle: str(a.turtle, "The Turtle"), why: str(a.why, "Why") })).proposeTerms) as
        { status: string; problems?: string[]; proposal?: { id: string; terms: unknown[] } };
      if (r.status !== "ok") return { status: r.status, problems: r.problems, next: "Fix the Turtle and propose again." };
      return { status: "ok", proposal: r.proposal, next: "The ontology's keepers review it; nothing is usable until they add it. term_proposals shows where it stands." };
    },
  },
  {
    name: "term_proposals",
    title: "Proposals of new terms",
    description: "The proposals of new ontology terms this person sent (all of them for admins and modelers), newest first, with their status: open, pulled (being added) or declined.",
    inputSchema: obj({}),
    annotations: READ,
    async run(_a, port) {
      return { proposals: unwrap((await port.gql<{ termProposals: unknown }>(Q.termProposals)).termProposals) };
    },
  },
  {
    name: "save_option",
    title: "Save a planning option",
    description: "CHANGES the home's configurations, never the live one: saves Turtle as a planning option, new (based on the live configuration) or replacing an open option's graph. The Turtle is the WHOLE graph of the option, checked before it is kept. For the home's owners. For rooms, levels and buildings use the spaces tools instead (add_space, change_space, change_spaces): they follow the ontology's rules.",
    inputSchema: obj({
      home: HOME,
      turtle: { type: "string", description: "The complete graph of the option, Turtle." },
      option: { type: "string", description: "An open option to replace (<homeId>-pNN); a new one when left out." },
      label: { type: "string", description: "A new option's name." },
    }, ["home", "turtle"]),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(a, port) {
      const h = await homeOf(port, a.home);
      const turtle = str(a.turtle, "The Turtle");
      parse(turtle); // refuse what is not Turtle before anything is made
      let option = typeof a.option === "string" ? a.option.trim() : "";
      let baseVersion: number;
      if (!option) {
        const live = (await overview(port, h.homeId)).live;
        if (!live) throw new Error("This home has no live configuration to base an option on.");
        const made = (await port.gql<{ createHomeConfigOption: { id: string; version?: number } }>(Q.createOption, {
          homeId: h.homeId, basedOn: live, label: typeof a.label === "string" && a.label.trim() ? a.label.trim() : "From claude.ai",
        })).createHomeConfigOption;
        option = made.id;
        baseVersion = made.version ?? 1;
      } else {
        const o = (await overview(port, h.homeId)).options.find((x) => x.id === option);
        if (!o) throw new Error(`No option ${option}.`);
        if (o.status === "promoted") throw new Error(`${option} is already live; save a new option.`);
        baseVersion = o.version ?? 1;
      }
      type Save = { status: string; key?: string; url?: string; version?: number; triples?: number; currentVersion?: number; problems?: string[] };
      const step1 = (await port.gql<{ saveHomeConfigOption: Save }>(Q.saveOption, { homeId: h.homeId, option, baseVersion })).saveHomeConfigOption;
      if (step1.status !== "ready" || !step1.url || !step1.key) return { option, ...step1 };
      await port.put(step1.url, turtle);
      const step2 = (await port.gql<{ saveHomeConfigOption: Save }>(Q.saveOption, { homeId: h.homeId, option, baseVersion, key: step1.key })).saveHomeConfigOption;
      return { option, ...step2, next: approve(port) };
    },
  },
];

export const toolList = () =>
  TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations }));

export async function callTool(name: string, args: Args, port: Port) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { isError: true, content: [{ type: "text", text: `No tool ${name}.` }] };
  try {
    const raw = await tool.run(args ?? {}, port);
    const { images, ...out } = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : { value: raw }) as Record<string, unknown> & Images;
    const shown = Array.isArray(raw) ? raw : out;
    return {
      content: [
        { type: "text", text: JSON.stringify(shown, null, 1) },
        ...(images ?? []).flatMap((i) => [...(i.caption ? [{ type: "text", text: i.caption }] : []), { type: "image", data: i.data, mimeType: i.mimeType }]),
      ],
      structuredContent: Array.isArray(raw) ? { items: raw } : out,
    };
  } catch (err) {
    return { isError: true, content: [{ type: "text", text: (err as Error).message || "Refused." }] };
  }
}

export { labelOf };
