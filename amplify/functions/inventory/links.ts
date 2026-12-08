/**
 * An organisation's catalogue kept in step with Maker-5 (darkfactory ADR 0023,
 * maker-5-shared ADR-0037).
 *
 * An admin of a DHC organisation links it to a Maker-5 organisation the way an
 * edge is linked (RFC 8628): DHC asks Maker-5 for a code, a Maker-5 admin
 * approves it on Maker-5's /link page, DHC collects the token. The token is
 * kept in Secrets Manager, never in DynamoDB; the link's row (OrgLinks) holds
 * only its state. Every 15 minutes (EventBridge) and on "Sync now", the
 * articles with `sync` on are exchanged both ways (@dlab5/inventory sync.ts):
 * Maker-5's changes are applied here, then ours are sent there.
 */
import {
  CreateSecretCommand, DeleteSecretCommand, GetSecretValueCommand, PutSecretValueCommand,
  ResourceExistsException, ResourceNotFoundException, SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import * as st from "@dlab5/inventory/store";
import type { SyncView } from "@dlab5/inventory/sync";

export const SYSTEM = "maker5";
const GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const EDGE_VERSION = "1.0.0";
/** Rotate the token once it is half a year old (Maker-5's live a year). */
const ROTATE_AFTER_MS = 182 * 24 * 3600 * 1000;

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const sm = new SecretsManagerClient({});
const table = () => process.env.ORGLINKS_TABLE_NAME!;
const edge = () => (process.env.MAKER5_EDGE_URL ?? "").replace(/\/$/, "");
const site = () => process.env.SITE_URL ?? "https://portal.digitalhome.cloud/";
const secretName = (orgId: string) => `${process.env.SECRET_PREFIX ?? "dhc/sandbox/orglink"}/${orgId}/${SYSTEM}`;

export interface Link {
  orgId: string; system: string;
  status: "pending" | "linked" | "failed";
  userCode?: string; verifyUrl?: string; expiresAt?: string;
  linkedAt?: string; linkedBy?: string; startedBy?: string;
  lastSync?: string; lastResult?: { pulled: number; pushed: number; kept: number; errors: string[] };
}
interface Secret { deviceCode?: string; token?: string; obtainedAt?: string }

/** The actor the sync writes as: the organisation's admin, for the store's checks. */
const syncActor = (orgId: string): st.Actor => ({
  by: `sync:${SYSTEM}`, tenants: new Set([orgId]), admin: (t) => t === orgId,
  usesSpace: () => false, seesSpace: () => false, worksSpace: () => false,
});

/** A link the person may see: never the token or device code. */
const shown = (l: Link | undefined) => l ? {
  system: l.system, status: l.status, userCode: l.status === "pending" ? l.userCode : undefined,
  verifyUrl: l.status === "pending" ? l.verifyUrl : undefined, expiresAt: l.status === "pending" ? l.expiresAt : undefined,
  linkedAt: l.linkedAt, lastSync: l.lastSync, lastResult: l.lastResult,
} : null;

async function getLink(orgId: string): Promise<Link | undefined> {
  const r = await doc.send(new GetCommand({ TableName: table(), Key: { orgId, system: SYSTEM } }));
  return r.Item as Link | undefined;
}
async function readSecret(orgId: string): Promise<Secret> {
  try {
    const r = await sm.send(new GetSecretValueCommand({ SecretId: secretName(orgId) }));
    return JSON.parse(r.SecretString ?? "{}") as Secret;
  } catch (e) {
    if (e instanceof ResourceNotFoundException) return {};
    throw e;
  }
}
async function writeSecret(orgId: string, s: Secret) {
  const SecretString = JSON.stringify(s);
  try {
    await sm.send(new CreateSecretCommand({ Name: secretName(orgId), SecretString, Description: "DHC organisation ↔ Maker-5 link (ADR 0023)" }));
  } catch (e) {
    if (!(e instanceof ResourceExistsException)) throw e;
    await sm.send(new PutSecretValueCommand({ SecretId: secretName(orgId), SecretString }));
  }
}

async function post<T>(path: string, body: unknown, token?: string): Promise<{ status: number; json: T }> {
  if (!edge()) throw new st.Refused("Maker-5 is not configured here.");
  const r = await fetch(`${edge()}/edge/v1/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-edge-version": EDGE_VERSION, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(10000),
  });
  const json = (await r.json().catch(() => ({}))) as T;
  return { status: r.status, json };
}

/* -- the person's side: link, check, unlink -------------------------------- */

export async function linkStatus(orgId: string) {
  return shown(await getLink(orgId));
}

export async function startLink(orgId: string, by: string) {
  const existing = await getLink(orgId);
  if (existing?.status === "linked") throw new st.Refused("This organisation is already linked to Maker-5. Unlink it first.");
  const { status, json } = await post<{ device_code?: string; user_code?: string; verification_uri_complete?: string; expires_in?: number; error?: string }>(
    "device_authorization", { client_id: "digitalhome.cloud", device_info: { hostname: "digitalhome.cloud", dhe_version: EDGE_VERSION, machine_id: `dhc-org:${orgId}` } });
  if (status !== 200 || !json.device_code || !json.user_code) throw new st.Refused(`Maker-5 did not answer (${json.error ?? status}). Try again later.`);
  await writeSecret(orgId, { deviceCode: json.device_code });
  const link: Link = {
    orgId, system: SYSTEM, status: "pending", userCode: json.user_code, verifyUrl: json.verification_uri_complete,
    expiresAt: new Date(Date.now() + (json.expires_in ?? 600) * 1000).toISOString(), startedBy: by,
  };
  await doc.send(new PutCommand({ TableName: table(), Item: link }));
  return shown(link);
}

/** Collect the token once a Maker-5 admin approved the code. */
export async function pollLink(orgId: string, by: string) {
  const link = await getLink(orgId);
  if (!link) throw new st.Refused("Start the link first.");
  if (link.status !== "pending") return shown(link);
  const secret = await readSecret(orgId);
  if (!secret.deviceCode) throw new st.Refused("Start the link again.");
  const { status, json } = await post<{ access_token?: string; error?: string }>(
    "token", { grant_type: GRANT, device_code: secret.deviceCode, client_id: "digitalhome.cloud" });
  if (status === 200 && json.access_token) {
    await writeSecret(orgId, { token: json.access_token, obtainedAt: new Date().toISOString() });
    const done: Link = { orgId, system: SYSTEM, status: "linked", linkedAt: new Date().toISOString(), linkedBy: by };
    await doc.send(new PutCommand({ TableName: table(), Item: done }));
    return shown(done);
  }
  if (json.error === "authorization_pending" || json.error === "slow_down") return shown(link);
  // denied or expired: the person starts again
  await doc.send(new DeleteCommand({ TableName: table(), Key: { orgId, system: SYSTEM } }));
  await dropSecret(orgId);
  throw new st.Refused(json.error === "access_denied" ? "Maker-5 refused the link." : "The code expired. Start the link again.");
}

async function dropSecret(orgId: string) {
  await sm.send(new DeleteSecretCommand({ SecretId: secretName(orgId), ForceDeleteWithoutRecovery: true }))
    .catch((e) => { if (!(e instanceof ResourceNotFoundException)) throw e; });
}

/** Ends the link here. The articles stay as they are; revoke the edge on Maker-5 too. */
export async function unlink(orgId: string) {
  await doc.send(new DeleteCommand({ TableName: table(), Key: { orgId, system: SYSTEM } }));
  await dropSecret(orgId);
  return null;
}

/* -- the sync ---------------------------------------------------------------- */

async function tokenFor(orgId: string): Promise<string> {
  const s = await readSecret(orgId);
  if (!s.token) throw new st.Refused("This organisation is not linked to Maker-5.");
  if (!s.obtainedAt || Date.now() - Date.parse(s.obtainedAt) > ROTATE_AFTER_MS) {
    const { status, json } = await post<{ access_token?: string }>("token/rotate", {}, s.token);
    if (status === 200 && json.access_token) {
      await writeSecret(orgId, { token: json.access_token, obtainedAt: new Date().toISOString() });
      return json.access_token;
    }
  }
  return s.token;
}

const articleUrl = (id: string) => `${site()}inventory/?tab=catalogue&article=${encodeURIComponent(id)}`;

/** One run for one organisation: Maker-5's changes here, then ours there. */
export async function syncOrg(orgId: string) {
  const link = await getLink(orgId);
  if (link?.status !== "linked") throw new st.Refused("This organisation is not linked to Maker-5.");
  const result = { pulled: 0, pushed: 0, kept: 0, errors: [] as string[] };
  const actor = syncActor(orgId);
  const fail = (what: string, e: unknown) => result.errors.length < 10 && result.errors.push(`${what}: ${(e as Error).message ?? e}`);
  try {
    const token = await tokenFor(orgId);
    const m5 = async <T>(path: string, body: unknown) => {
      const r = await post<T & { error?: string; message?: string }>(`materials/${path}`, body, token);
      if (r.status === 410 || r.status === 401) throw new st.Refused("Maker-5 no longer accepts this link: link it again.");
      if (r.status !== 200) throw new Error(r.json.message ?? r.json.error ?? `HTTP ${r.status}`);
      return r.json;
    };

    // 1. theirs, here
    const theirs = (await m5<{ articles: SyncView[] }>("sync/list", {})).articles ?? [];
    for (const v of theirs) {
      try {
        const got = await st.applyTwin(actor, orgId, SYSTEM, v);
        if (got.status === "kept") { result.kept++; continue; }
        await m5("sync/mark", { id: v.id, twin: { id: got.id, url: articleUrl(got.id) }, sentAt: v.updatedAt });
        result.pulled++;
      } catch (e) { fail(`from Maker-5 ${v.id}`, e); }
    }
    // 2. ours, there
    const ours = await st.syncedArticles(actor, orgId, SYSTEM);
    for (const v of ours) {
      try {
        const got = await m5<{ status: string; id: string }>("sync/apply", { view: { ...v, url: articleUrl(v.id) } });
        if (got.status === "kept") { result.kept++; continue; }
        await st.markSynced(actor, orgId, v.id, { system: SYSTEM, id: got.id }, v.updatedAt);
        result.pushed++;
      } catch (e) { fail(`to Maker-5 ${v.id}`, e); }
    }
  } catch (e) {
    fail("sync", e);
  }
  const at = new Date().toISOString();
  await doc.send(new UpdateCommand({
    TableName: table(), Key: { orgId, system: SYSTEM }, UpdateExpression: "SET lastSync = :a, lastResult = :r",
    ConditionExpression: "attribute_exists(orgId)", ExpressionAttributeValues: { ":a": at, ":r": result },
  })).catch(() => undefined);
  return { lastSync: at, ...result };
}

/** The scheduled run: every linked organisation, one after the other. */
export async function syncAll() {
  const r = await doc.send(new ScanCommand({ TableName: table(), FilterExpression: "#s = :l AND #y = :m",
    ExpressionAttributeNames: { "#s": "status", "#y": "system" }, ExpressionAttributeValues: { ":l": "linked", ":m": SYSTEM } }));
  const out: Record<string, unknown> = {};
  for (const l of (r.Items ?? []) as Link[]) out[l.orgId] = await syncOrg(l.orgId).catch((e) => ({ error: String(e) }));
  return out;
}
