// labels (AppSync): `labels(op, args)` reads, `changeLabels(op, args)` writes
// (darkfactory ADR 0024; copied from Maker-5's, ADR-0035/0036 in
// maker-5-shared). Every operation is on the caller's own labels, keyed by
// their Cognito sub. Code labels name one of the caller's organisations, a
// folder one of the homes they keep. Not from a chat (ADR 0022): claude.ai has
// no label tools yet.

import type { AppSyncIdentityCognito, AppSyncResolverEvent } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { noChat } from "../mcp-shared/clientName";
import { homesOfOrg, rightsOf } from "../organisations-shared/orgs";
import { type Db, Refused, makeStore } from "./store";

type Args = { op?: string; args?: string | Record<string, unknown> };

export const READ_OPS = new Set(["queue", "folders", "designs", "design"]);
export const WRITE_OPS = new Set(["enqueue", "dequeue", "clearQueue", "saveFolder", "deleteFolder", "saveDesign", "deleteDesign", "replaceDesigns"]);

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const TABLE = () => process.env.LABELS_TABLE_NAME ?? "";

export const dynamo: Db = {
  async get(owner, id) { return (await doc.send(new GetCommand({ TableName: TABLE(), Key: { owner, id } }))).Item as never; },
  async put(row) { await doc.send(new PutCommand({ TableName: TABLE(), Item: row })); },
  async del(owner, id) { await doc.send(new DeleteCommand({ TableName: TABLE(), Key: { owner, id } })); },
  async list(owner, prefix) {
    const out: Record<string, unknown>[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const r = await doc.send(new QueryCommand({ TableName: TABLE(), KeyConditionExpression: "#o = :o AND begins_with(#i, :p)",
        ExpressionAttributeNames: { "#o": "owner", "#i": "id" }, ExpressionAttributeValues: { ":o": owner, ":p": prefix },
        ExclusiveStartKey: start }));
      out.push(...(r.Items ?? []));
      start = r.LastEvaluatedKey;
    } while (start);
    return out as never;
  },
};

export interface Ctx { owner: string; tenants: Set<string>; homes: () => Promise<Set<string>> }

export async function run(op: string, a: Record<string, unknown>, ctx: Ctx, db: Db = dynamo) {
  const st = makeStore(db);
  const o = ctx.owner;
  switch (op) {
    case "queue": return st.queue(o);
    case "folders": return st.folders(o);
    case "designs": return st.designs(o, a.folderId ? String(a.folderId) : undefined);
    case "design": return st.design(o, String(a.id ?? ""));
    case "enqueue": return st.enqueue(o, a.items, { tenants: ctx.tenants });
    case "dequeue": return st.dequeue(o, a.ids);
    case "clearQueue": return st.clearQueue(o);
    case "saveFolder": return st.saveFolder(o, a as never, { homes: a.homeId ? await ctx.homes() : undefined });
    case "deleteFolder": return st.deleteFolder(o, String(a.id ?? ""));
    case "saveDesign": return st.saveDesign(o, (a.design ?? a) as Record<string, unknown>);
    case "deleteDesign": return st.deleteDesign(o, String(a.id ?? ""));
    case "replaceDesigns": return st.replaceDesigns(o, String(a.folderId ?? ""), a.designs);
  }
  throw new Refused(`No operation ${op}.`);
}

/** Gen 2 hands a function resolver the field at the top of the event and leaves info empty. */
export const isWrite = (event: { fieldName?: string; info?: { fieldName?: string } }) =>
  (event.fieldName ?? event.info?.fieldName) === "changeLabels";

const handle = async (event: AppSyncResolverEvent<Args>) => {
  const identity = event.identity as AppSyncIdentityCognito | undefined;
  if (!identity?.sub) throw new Error("Unauthenticated");
  const op = String(event.arguments?.op ?? "");
  const raw = event.arguments?.args;
  const a: Record<string, unknown> = typeof raw === "string" ? JSON.parse(raw || "{}") : raw ?? {};
  const write = isWrite(event as never);
  if (write ? !WRITE_OPS.has(op) : !READ_OPS.has(op)) throw new Error(write ? "That is a read: use labels." : "That is a change: use changeLabels.");
  try {
    const r = await rightsOf({ sub: identity.sub, username: identity.username, groups: identity.groups || [] });
    // the homes a person keeps: their own, and every home of an organisation they administer
    const homes = async () => {
      const out = new Set(r.homes);
      for (const org of r.admins) for (const h of await homesOfOrg(org)) if (h.homeId) out.add(h.homeId);
      return out;
    };
    const out = await run(op, a, { owner: identity.sub, tenants: r.orgs, homes });
    return JSON.stringify(out ?? null);
  } catch (e) {
    if (e instanceof Refused) throw new Error(e.message);
    throw e;
  }
};

export const handler = noChat("labels", handle);
