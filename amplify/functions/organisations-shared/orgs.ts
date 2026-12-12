// Organisations (darkfactory ADR 0021, amended 2026-12-08): the rec:Organization
// that owns homes (rec:owns) and keeps one catalogue for all of them. It is the
// inventory's tenant; each of its homes is a space of it.
//
//   Organizations  orgId                  o-… , name, recClass, personalOf?, createdAt/By
//   OrgMembers     sub, orgId             role admin | member (rec:hasMember); byOrg (orgId, sub)
//                  sub, "personal"        → personalOrg: the person's own organisation
//   DigitalHome    organizationId         the organisation that owns the home
//
// Every home belongs to exactly one organisation. A home made before
// organisations existed goes, the first time a function needs it, to the
// personal organisation of the person who created it (made then, once, even
// when two functions race), the demo homes to the platform's.
//
// Who may do what: an organisation's admins keep its catalogue and all its
// homes; dhc-admins are admins of every organisation. A home's owners
// (DigitalHome.owners) keep that home and read the catalogue: they are in
// the organisation for reading without being members of it.

import { ConditionalCheckFailedException, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, ScanCommand, UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { webcrypto } from "node:crypto";
import { ALPHABET, ensureHomeId, type HomeRow } from "../home-id/home-id";

export const ORG_ID = /^o-[abcdefghjkmnpqrstuvwxyz23456789]{10}$/;
/** REC's organisations a person picks from; rec:Organization when not said. */
export const REC_CLASSES = ["rec:Organization", "rec:Company", "rec:Department"] as const;
export type RecClass = (typeof REC_CLASSES)[number];
export type Role = "admin" | "member";
/** Who owns the demo homes, and any home no person created. */
export const PLATFORM = "platform";

export interface Org {
  orgId: string; name: string; recClass: RecClass; personalOf?: string;
  createdAt: string; createdBy: string; updatedAt?: string;
}
export interface Member { sub: string; orgId: string; role: Role; email?: string; addedAt: string; addedBy: string }
export type Home = HomeRow & { organizationId?: string; createdBy?: string; city?: string };
export interface Who { sub?: string; username?: string; groups?: string[] }

export class OrgRefused extends Error {}

const rawClient = new DynamoDBClient({});
let raw: { send(command: any): Promise<any> } = rawClient;
let doc: { send(command: any): Promise<any> } =
  DynamoDBDocumentClient.from(rawClient, { marshallOptions: { removeUndefinedValues: true } });
/** Tests only: the document client, and the plain one ensureHomeId speaks to. */
export const useDoc = (client: { send(command: any): Promise<any> }, plain = client) => { doc = client; raw = plain; };

const T = {
  orgs: () => process.env.ORGANIZATIONS_TABLE_NAME!,
  members: () => process.env.ORG_MEMBERS_TABLE_NAME!,
  homes: () => process.env.DIGITALHOME_TABLE_NAME!,
};
const now = () => new Date().toISOString();

export function mintOrgId(): string {
  const out: string[] = [];
  while (out.length < 10) {
    for (const b of webcrypto.getRandomValues(new Uint8Array(16))) {
      if (b < 248 && out.length < 10) out.push(ALPHABET[b % ALPHABET.length]);
    }
  }
  return "o-" + out.join("");
}

export const isDhcAdmin = (who: Who) => (who.groups || []).includes("dhc-admins");

export function orgName(v: unknown): string {
  const name = String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!name) throw new OrgRefused("An organisation needs a name.");
  return name;
}
export function recClass(v: unknown): RecClass {
  const c = String(v ?? "rec:Organization");
  if (!(REC_CLASSES as readonly string[]).includes(c)) throw new OrgRefused(`No organisation class ${c}.`);
  return c as RecClass;
}

/* ---------------------------------------------------------------- reads ---- */

export async function getOrg(orgId: string): Promise<Org | null> {
  if (!ORG_ID.test(orgId)) return null;
  return ((await doc.send(new GetCommand({ TableName: T.orgs(), Key: { orgId } }))).Item as Org) ?? null;
}

export async function mustOrg(orgId: unknown): Promise<Org> {
  const o = await getOrg(String(orgId ?? ""));
  if (!o) throw new OrgRefused("No such organisation.");
  return o;
}

/** The organisations a person is a member of, with the role. */
export async function membershipsOf(sub: string): Promise<Member[]> {
  if (!sub) return [];
  const r = await doc.send(new QueryCommand({
    TableName: T.members(), KeyConditionExpression: "#s = :s", ExpressionAttributeNames: { "#s": "sub" },
    ExpressionAttributeValues: { ":s": sub },
  }));
  return ((r.Items ?? []) as Member[]).filter((m) => ORG_ID.test(m.orgId));
}

export async function membersOf(orgId: string): Promise<Member[]> {
  const r = await doc.send(new QueryCommand({
    TableName: T.members(), IndexName: "byOrg", KeyConditionExpression: "orgId = :o", ExpressionAttributeValues: { ":o": orgId },
  }));
  return (r.Items ?? []) as Member[];
}

async function scanHomes(filter: string, values: Record<string, unknown>, names?: Record<string, string>): Promise<Home[]> {
  const out: Home[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const r = await doc.send(new ScanCommand({
      TableName: T.homes(), FilterExpression: filter, ExpressionAttributeValues: values,
      ...(names ? { ExpressionAttributeNames: names } : {}), ExclusiveStartKey: start,
    }));
    out.push(...((r.Items ?? []) as Home[]));
    start = r.LastEvaluatedKey;
  } while (start);
  return out;
}

/** The homes this person owns (a handful; a filtered Scan, as edgeHomes). */
export const homesOwnedBy = (sub: string) =>
  sub ? scanHomes("contains(#o, :sub)", { ":sub": sub }, { "#o": "owners" }) : Promise.resolve([]);

/** The homes an organisation owns (rec:owns). */
export const homesOfOrg = (orgId: string) => scanHomes("organizationId = :o", { ":o": orgId });

/* ------------------------------------------------------------ the rights ---- */

/** What one person may do across organisations, worked out once per request. */
export interface Rights {
  /** Organisations whose catalogue the person reads. */
  orgs: Set<string>;
  /** Organisations the person administers. */
  admins: Set<string>;
  /** Homes (homeIds) the person owns, and so keeps. */
  homes: Set<string>;
  dhcAdmin: boolean;
}

export async function rightsOf(who: Who): Promise<Rights> {
  const sub = who.sub || "";
  const [members, owned] = await Promise.all([membershipsOf(sub), homesOwnedBy(sub)]);
  const homes = new Set<string>();
  const orgs = new Set(members.map((m) => m.orgId));
  for (const h of owned) {
    const org = await orgOfHome(h);
    homes.add(h.homeId!);
    orgs.add(org);
  }
  return {
    orgs, homes, dhcAdmin: isDhcAdmin(who),
    admins: new Set(members.filter((m) => m.role === "admin").map((m) => m.orgId)),
  };
}

export const administersOrg = (r: Rights, orgId: string) => r.dhcAdmin || r.admins.has(orgId);
export const readsOrg = (r: Rights, orgId: string) => r.dhcAdmin || r.orgs.has(orgId);
/** May the person keep this home: an owner, or an admin of its organisation. */
export const keepsHome = (r: Rights, home: Home) =>
  r.homes.has(home.homeId!) || administersOrg(r, home.organizationId!);

/* --------------------------------------------- every home has an organisation ---- */

/**
 * The person's own organisation, made the first time it is needed. Two
 * functions racing make one: the pointer row is written conditionally, and
 * the loser drops the organisation it made.
 */
export async function personalOrg(sub: string): Promise<string> {
  const had = (await doc.send(new GetCommand({ TableName: T.members(), Key: { sub, orgId: "personal" } }))).Item as
    { personalOrg?: string } | undefined;
  if (had?.personalOrg) return had.personalOrg;
  const orgId = mintOrgId();
  const at = now();
  await doc.send(new PutCommand({
    TableName: T.orgs(), ConditionExpression: "attribute_not_exists(orgId)",
    Item: { orgId, name: sub === PLATFORM ? "DigitalHome.Cloud" : "Personal", recClass: "rec:Organization",
      personalOf: sub, createdAt: at, createdBy: sub } satisfies Org,
  }));
  try {
    await doc.send(new PutCommand({
      TableName: T.members(), ConditionExpression: "attribute_not_exists(#s)", ExpressionAttributeNames: { "#s": "sub" },
      Item: { sub, orgId: "personal", personalOrg: orgId, addedAt: at },
    }));
  } catch (e) {
    if (!(e instanceof ConditionalCheckFailedException) && (e as { name?: string }).name !== "ConditionalCheckFailedException") throw e;
    await doc.send(new DeleteCommand({ TableName: T.orgs(), Key: { orgId } }));
    return personalOrg(sub);
  }
  if (sub !== PLATFORM) {
    await doc.send(new PutCommand({
      TableName: T.members(), Item: { sub, orgId, role: "admin", addedAt: at, addedBy: sub } satisfies Member,
    }));
  }
  return orgId;
}

/**
 * The organisation that owns this home; a home without one goes to the
 * personal organisation of who created it (the demo homes to the platform's),
 * once: the update only sets it where it is not set.
 */
export async function orgOfHome(home: Home): Promise<string> {
  if (home.organizationId && ORG_ID.test(home.organizationId)) return home.organizationId;
  await ensureHomeId(raw, T.homes(), home);
  const creator = home.isDemo ? PLATFORM : home.createdBy || home.owners?.[0] || PLATFORM;
  const orgId = await personalOrg(creator);
  try {
    await doc.send(new UpdateCommand({
      TableName: T.homes(), Key: { smartHomeId: home.smartHomeId },
      UpdateExpression: "SET organizationId = :o",
      ConditionExpression: "attribute_exists(smartHomeId) AND attribute_not_exists(organizationId)",
      ExpressionAttributeValues: { ":o": orgId },
    }));
    home.organizationId = orgId;
  } catch (e) {
    if ((e as { name?: string }).name !== "ConditionalCheckFailedException") throw e;
    const now = (await doc.send(new GetCommand({ TableName: T.homes(), Key: { smartHomeId: home.smartHomeId } }))).Item as Home | undefined;
    if (!now?.organizationId) throw new Error(`DigitalHome ${home.smartHomeId} not found`);
    home.organizationId = now.organizationId;
  }
  return home.organizationId!;
}

/* --------------------------------------------------------------- changes ---- */

export async function createOrg(who: Who, name: unknown, cls: unknown): Promise<Org> {
  const sub = who.sub || "";
  if (!sub) throw new OrgRefused("Sign in first.");
  const org: Org = { orgId: mintOrgId(), name: orgName(name), recClass: recClass(cls), createdAt: now(), createdBy: sub };
  await doc.send(new PutCommand({ TableName: T.orgs(), Item: org, ConditionExpression: "attribute_not_exists(orgId)" }));
  await doc.send(new PutCommand({ TableName: T.members(), Item: { sub, orgId: org.orgId, role: "admin", addedAt: org.createdAt, addedBy: sub } }));
  return org;
}

export async function updateOrg(orgId: string, ch: { name?: unknown; recClass?: unknown }): Promise<Org> {
  const o = await mustOrg(orgId);
  const next = {
    ...o,
    ...(ch.name !== undefined ? { name: orgName(ch.name) } : {}),
    ...(ch.recClass !== undefined ? { recClass: recClass(ch.recClass) } : {}),
    updatedAt: now(),
  };
  await doc.send(new PutCommand({ TableName: T.orgs(), Item: next, ConditionExpression: "attribute_exists(orgId)" }));
  return next;
}

export async function setMember(orgId: string, sub: string, role: Role, by: string, email?: string): Promise<Member> {
  if (role !== "admin" && role !== "member") throw new OrgRefused("A member is an admin or a member.");
  await mustOrg(orgId);
  const had = (await membersOf(orgId)).find((m) => m.sub === sub);
  if (had?.role === "admin" && role !== "admin") await keepOneAdmin(orgId, sub);
  const m: Member = { sub, orgId, role, ...(email ? { email } : {}), addedAt: had?.addedAt ?? now(), addedBy: had?.addedBy ?? by };
  await doc.send(new PutCommand({ TableName: T.members(), Item: m }));
  return m;
}

export async function removeMember(orgId: string, sub: string): Promise<void> {
  const had = (await membersOf(orgId)).find((m) => m.sub === sub);
  if (!had) throw new OrgRefused("Not a member.");
  if (had.role === "admin") await keepOneAdmin(orgId, sub);
  await doc.send(new DeleteCommand({ TableName: T.members(), Key: { sub, orgId } }));
}

async function keepOneAdmin(orgId: string, leaving: string) {
  const others = (await membersOf(orgId)).filter((m) => m.role === "admin" && m.sub !== leaving);
  if (!others.length) throw new OrgRefused("An organisation keeps at least one admin.");
}

/** A home goes to another organisation (only while its inventory is empty: see the organisations function). */
export async function setHomeOrg(home: Home, orgId: string): Promise<void> {
  await doc.send(new UpdateCommand({
    TableName: T.homes(), Key: { smartHomeId: home.smartHomeId },
    UpdateExpression: "SET organizationId = :o", ConditionExpression: "organizationId = :was",
    ExpressionAttributeValues: { ":o": orgId, ":was": home.organizationId },
  }));
  home.organizationId = orgId;
}

/* ------------------------------------------------------------- the graph ---- */

export const ORG_BASE = "https://digitalhome.cloud/id/";
const lit = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;

/**
 * The organisation in REC, as Turtle: what it is, the homes it owns
 * (rec:owns) and its members (rec:hasMember). Homes and people are named by
 * their meaningless ids, never by an address or an e-mail.
 */
export function orgTurtle(org: Org, homes: Array<Pick<Home, "homeId">>, members: Array<Pick<Member, "sub" | "role">>): string {
  const lines = [
    "@prefix rec: <https://w3id.org/rec#> .",
    "@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .",
    "",
    `<${ORG_BASE}${org.orgId}> a ${org.recClass} ;`,
    `  rdfs:label ${lit(org.name)}` +
      [...homes.filter((h) => h.homeId).map((h) => ` ;\n  rec:owns <${ORG_BASE}${h.homeId}>`),
        ...members.map((m) => ` ;\n  rec:hasMember <${ORG_BASE}person/${m.sub}>`)].join("") + " .",
  ];
  return lines.join("\n") + "\n";
}
