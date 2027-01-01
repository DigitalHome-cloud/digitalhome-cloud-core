// Capture links and their drafts (darkfactory ADR 0029).
//
//   CaptureLinks (id)          one row per link and its draft: home, label,
//                              the token's hash, expiry, status, counts;
//     index byKey (keyHash)    the phone's token → its link
//     index byHome (homeId, createdAt)  a home's links and drafts, the inbox
//   S3 configurations/<homeId>/capture/<id>.json   the draft's entries
//
// The token itself is never stored; a link is found by its hash.

import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { GetItemCommand, PutItemCommand, QueryCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { awsClients, type Clients } from "../graph-store/store";
import { CaptureRefused, DEFAULT_HOURS, LIMIT, STAGES, hashKey, mintId, mintKey, type Draft, type LinkRow, type Stage, type Status } from "./capture";

const TABLE = () => process.env.CAPTURE_LINKS_TABLE_NAME!;
const BUCKET = () => process.env.STORAGE_BUCKET_NAME!;
const draftKey = (home: string, id: string) => `configurations/${home}/capture/${id}.json`;
const ID = /^c-[a-z0-9]{8}$/;

export class CaptureStore {
  constructor(private readonly clients?: Clients) {}
  private get c(): Clients { return this.clients ?? awsClients(); }

  /** A new link and its empty draft; the token is returned once, here. */
  async create(home: string, smartHomeId: string | undefined, label: unknown, hours: unknown, by: string, source?: string, stage?: unknown): Promise<{ row: LinkRow; key: string }> {
    const h = hours === undefined || hours === null || hours === "" ? DEFAULT_HOURS : Number(hours);
    if (!Number.isFinite(h) || h < 1 || h > LIMIT.hours) throw new CaptureRefused(`A link lasts 1 to ${LIMIT.hours} hours.`);
    const name = String(label ?? "").trim().slice(0, LIMIT.label) || `Walk ${new Date().toISOString().slice(0, 10)}`;
    if (stage && !STAGES.includes(stage as Stage)) throw new CaptureRefused(`A walk's stage is ${STAGES.join(", ")}.`);
    const key = mintKey();
    const row: LinkRow = {
      id: mintId("c"), homeId: home, ...(smartHomeId ? { smartHomeId } : {}), label: name, keyHash: hashKey(key),
      createdAt: new Date().toISOString(), createdBy: by, expiresAt: Math.floor(Date.now() / 1000 + h * 3600), status: "open", entries: 0,
      ...(source ? { source } : {}), ...(stage ? { stage: stage as Stage } : {}),
    };
    await this.writeDraft({ id: row.id, homeId: home, label: name, entries: [], comments: [] });
    await this.c.ddb.send(new PutItemCommand({ TableName: TABLE(), Item: marshall(row), ConditionExpression: "attribute_not_exists(id)" }));
    return { row, key };
  }

  async byKey(key: unknown): Promise<LinkRow | null> {
    const k = String(key ?? "");
    if (k.length < 20 || k.length > 100) return null;
    const res = await this.c.ddb.send(new QueryCommand({
      TableName: TABLE(), IndexName: "byKey", KeyConditionExpression: "keyHash = :k", ExpressionAttributeValues: marshall({ ":k": hashKey(k) }),
    }));
    const item = res.Items?.[0];
    return item ? (this.get(String(unmarshall(item).id))) : null;   // the index holds keys only: read the row itself
  }

  async get(id: unknown): Promise<LinkRow | null> {
    if (!ID.test(String(id ?? ""))) return null;
    const got = await this.c.ddb.send(new GetItemCommand({ TableName: TABLE(), Key: marshall({ id: String(id) }), ConsistentRead: true }));
    return got.Item ? (unmarshall(got.Item) as LinkRow) : null;
  }

  /** A link of this home, or a 400. */
  async ofHome(home: string, id: unknown): Promise<LinkRow> {
    const row = await this.get(id);
    if (!row || row.homeId !== home) throw new CaptureRefused(`No walk ${id} in this home.`);
    return row;
  }

  async list(home: string): Promise<LinkRow[]> {
    const rows: LinkRow[] = [];
    let start: Record<string, any> | undefined;
    do {
      const res = await this.c.ddb.send(new QueryCommand({
        TableName: TABLE(), IndexName: "byHome", KeyConditionExpression: "homeId = :h", ExpressionAttributeValues: marshall({ ":h": home }),
        ScanIndexForward: false, ExclusiveStartKey: start,
      }));
      for (const it of res.Items ?? []) rows.push(unmarshall(it) as LinkRow);
      start = res.LastEvaluatedKey;
    } while (start && rows.length < 200);
    return rows;
  }

  async readDraft(row: Pick<LinkRow, "id" | "homeId">): Promise<Draft> {
    const res = await this.c.s3.send(new GetObjectCommand({ Bucket: BUCKET(), Key: draftKey(row.homeId, row.id) }));
    return JSON.parse(await res.Body.transformToString()) as Draft;
  }

  async writeDraft(d: Draft) {
    await this.c.s3.send(new PutObjectCommand({
      Bucket: BUCKET(), Key: draftKey(d.homeId, d.id), Body: JSON.stringify(d), ContentType: "application/json",
    }));
  }

  /** The draft's new entries and count; the row's counts follow. */
  async saveDraft(row: LinkRow, d: Draft) {
    await this.writeDraft(d);
    await this.c.ddb.send(new UpdateItemCommand({
      TableName: TABLE(), Key: marshall({ id: row.id }), UpdateExpression: "SET entries = :n",
      ExpressionAttributeValues: marshall({ ":n": d.entries.length }),
    }));
  }

  /** open → submitted → taken → done; withdrawn stops the link, never the draft. */
  async setStatus(row: LinkRow, status: Status, extra: { option?: string } = {}) {
    const next: Record<Status, Status[]> = { open: ["submitted"], submitted: ["taken", "done", "open"], taken: ["done", "submitted"], done: ["submitted"] };
    if (!next[row.status].includes(status)) throw new CaptureRefused(`A walk that is ${row.status} cannot become ${status}.`);
    const at = new Date().toISOString();
    const sets = ["#s = :s", ...(status === "submitted" ? ["submittedAt = :at"] : []), ...(status === "taken" ? ["takenAt = :at"] : []), ...(extra.option ? ["#o = :o"] : [])];
    await this.c.ddb.send(new UpdateItemCommand({
      TableName: TABLE(), Key: marshall({ id: row.id }), UpdateExpression: `SET ${sets.join(", ")}`, ConditionExpression: "#s = :was",
      ExpressionAttributeNames: { "#s": "status", ...(extra.option ? { "#o": "option" } : {}) },
      ExpressionAttributeValues: marshall({ ":s": status, ":was": row.status, ...(status === "submitted" || status === "taken" ? { ":at": at } : {}), ...(extra.option ? { ":o": extra.option } : {}) }),
    }));
    return { ...row, status, ...(status === "submitted" ? { submittedAt: at } : {}), ...(status === "taken" ? { takenAt: at } : {}), ...(extra.option ? { option: extra.option } : {}) };
  }

  async withdraw(row: LinkRow) {
    await this.c.ddb.send(new UpdateItemCommand({
      TableName: TABLE(), Key: marshall({ id: row.id }), UpdateExpression: "SET withdrawn = :t", ExpressionAttributeValues: marshall({ ":t": true }),
    }));
    return { ...row, withdrawn: true };
  }
}

let store = new CaptureStore();
export const useClients = (clients?: Clients) => { store = new CaptureStore(clients); };
export const captures = () => store;
