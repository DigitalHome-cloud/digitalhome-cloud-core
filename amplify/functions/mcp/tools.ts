import { CONCEPTS } from "./concepts.generated";
import type { Concept } from "./concepts.generated";
import { census, describe, find, labelOf, long, parse, rooms, short } from "./graph";
import type { Graph } from "./graph";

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
}

type Args = Record<string, unknown>;
interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  run(args: Args, port: Port): Promise<unknown>;
}

export const PROMOTERS = ["dhc-admins", "dhc-professional"];
export const mayPromote = (groups: string[]) => groups.some((g) => PROMOTERS.includes(g));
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
  promote: `mutation P($homeId: String!, $option: String!) { promoteHomeConfigOption(homeId: $homeId, option: $option) { status id version summary live problems } }`,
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
        mayPromote: mayPromote(port.groups),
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
          `Design and promote on the site when you like: ${port.site}`,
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
    name: "save_option",
    title: "Save a planning option",
    description: "CHANGES the home's configurations, never the live one: saves Turtle as a planning option, new (based on the live configuration) or replacing an open option's graph. The Turtle is the WHOLE graph of the option, checked before it is kept. For the home's owners.",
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
      return { option, ...step2, next: mayPromote(port.groups) ? "promote_option makes it live, after the person says so." : `Promote it on the site when ready: ${port.site}configurations/` };
    },
  },
  {
    name: "promote_option",
    title: "Make an option live",
    description: "CHANGES the home's LIVE configuration: the planning option becomes the next major version. Offered to professional plans and admins only; others promote on the site.",
    inputSchema: obj({ home: HOME, option: { type: "string" } }, ["home", "option"]),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async run(a, port) {
      if (!mayPromote(port.groups)) {
        return { refused: true, why: "Making an option live from a chat is for professional plans and admins.", promoteOnTheSite: `${port.site}configurations/` };
      }
      const h = await homeOf(port, a.home);
      return (await port.gql<{ promoteHomeConfigOption: unknown }>(Q.promote, { homeId: h.homeId, option: str(a.option, "The option") })).promoteHomeConfigOption;
    },
  },
];

export const toolList = () =>
  TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations }));

export async function callTool(name: string, args: Args, port: Port) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { isError: true, content: [{ type: "text", text: `No tool ${name}.` }] };
  try {
    const out = await tool.run(args ?? {}, port);
    return { content: [{ type: "text", text: JSON.stringify(out, null, 1) }], structuredContent: Array.isArray(out) ? { items: out } : (out as Record<string, unknown>) };
  } catch (err) {
    return { isError: true, content: [{ type: "text", text: (err as Error).message || "Refused." }] };
  }
}

export { labelOf };
