// edgeDeviceApproval — AppSync resolver for the Portal edge-management UI.
//
// Dispatches on event.info.fieldName:
//   describeDeviceCode(user_code)          — device_info for the /link screen.
//   approveDeviceCode(user_code, home_id?) — registers the box to the caller.
//     home_id is OPTIONAL (two-step model): omit it to register the edge to the
//     user now and link it to a home later from "My Edges".
//   denyDeviceCode(user_code)              — rejects the pairing.
//   listMyEdges                            — the caller's registered edges.
//   linkEdgeToHome(edge_id, home_id?)      — assign/reassign (or, with no
//     home_id, unassign) an edge the caller owns to a home they own.
//
// Trust anchor: the Cognito login. Registration binds the edge to the caller's
// sub; home assignment always verifies the caller owns both the edge and home.

import {
  QueryCommand,
  ScanCommand,
  UpdateItemCommand,
  GetItemCommand,
  DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { GetParametersCommand, SSMClient } from "@aws-sdk/client-ssm";
import type { AppSyncResolverEvent, AppSyncIdentityCognito } from "aws-lambda";
import { kindOf, workHomesFor } from "../edge-shared/kinds";
import { noChat } from "../mcp-shared/clientName";

const REGION = process.env.AWS_REGION || "eu-central-1";
const DIGITALHOME_TABLE = process.env.DIGITALHOME_TABLE_NAME!;
// The edge tables live in the "edge" nested stack. This Lambda is in "data",
// and the edge Lambdas read data tables, so naming the edge tables here would
// close a CloudFormation cycle (edge ↔ data). The edge stack publishes their
// names as SSM parameters under EDGE_TABLES_PARAM; they are read once.
let DEVICE_CODES_TABLE = process.env.DEVICE_CODES_TABLE_NAME || "";
let EDGE_REGISTRY_TABLE = process.env.EDGE_REGISTRY_TABLE_NAME || "";

async function edgeTables(): Promise<void> {
  if (DEVICE_CODES_TABLE && EDGE_REGISTRY_TABLE) return;
  const prefix = process.env.EDGE_TABLES_PARAM;
  if (!prefix) return;
  const got = await new SSMClient({ region: REGION }).send(
    new GetParametersCommand({ Names: [`${prefix}/DeviceCodes`, `${prefix}/EdgeRegistry`] })
  );
  for (const p of got.Parameters || []) {
    if (p.Name?.endsWith("/DeviceCodes")) DEVICE_CODES_TABLE = p.Value || "";
    if (p.Name?.endsWith("/EdgeRegistry")) EDGE_REGISTRY_TABLE = p.Value || "";
  }
}
const ADMIN_GROUP = "dhc-admins";

const ddb = new DynamoDBClient({ region: REGION });

interface Args {
  user_code?: string;
  home_id?: string;
  edge_id?: string;
}
interface DeviceInfo {
  machine_id?: string;
  hostname?: string;
  lan_ip?: string;
  dhe_version?: string;
  edge_kind?: string;
}
interface PendingRow {
  device_code: string;
  status: string;
  device_info?: DeviceInfo;
}

async function findByUserCode(userCode: string): Promise<PendingRow | null> {
  const idx = await ddb.send(
    new QueryCommand({
      TableName: DEVICE_CODES_TABLE,
      IndexName: "byUserCode",
      KeyConditionExpression: "user_code = :uc",
      ExpressionAttributeValues: marshall({ ":uc": userCode }),
      Limit: 1,
    })
  );
  if (!idx.Items || idx.Items.length === 0) return null;
  const key = unmarshall(idx.Items[0]);
  const res = await ddb.send(
    new GetItemCommand({
      TableName: DEVICE_CODES_TABLE,
      Key: marshall({ device_code: key.device_code }),
    })
  );
  if (!res.Item) return null;
  const row = unmarshall(res.Item);
  return {
    device_code: row.device_code as string,
    status: row.status as string,
    device_info: (row.device_info as DeviceInfo) || {},
  };
}

// Every home's ids and owners: few rows, read only when an edge reported homes.
async function allHomes(): Promise<{ smartHomeId: string; homeId?: string; owners?: string[] }[]> {
  const out: { smartHomeId: string; homeId?: string; owners?: string[] }[] = [];
  let start: Record<string, any> | undefined;
  do {
    const res = await ddb.send(
      new ScanCommand({
        TableName: DIGITALHOME_TABLE,
        ProjectionExpression: "smartHomeId, homeId, #o",
        ExpressionAttributeNames: { "#o": "owners" },
        ExclusiveStartKey: start,
      })
    );
    for (const i of res.Items || []) out.push(unmarshall(i) as any);
    start = res.LastEvaluatedKey;
  } while (start);
  return out;
}

// Owner of the DigitalHome, or admin.
async function callerOwnsHome(
  sub: string,
  isAdmin: boolean,
  homeId: string
): Promise<boolean> {
  if (isAdmin) return true;
  const res = await ddb.send(
    new GetItemCommand({
      TableName: DIGITALHOME_TABLE,
      Key: marshall({ smartHomeId: homeId }),
    })
  );
  if (!res.Item) return false;
  const home = unmarshall(res.Item);
  const owners: string[] = Array.isArray(home.owners) ? home.owners : [];
  return owners.includes(sub);
}

function toEdgeSummary(row: Record<string, unknown>, workHomes: string[] = []) {
  return {
    // pro | devops (ADR 0020): reported, else read from the tool name
    edge_kind: kindOf(row.edge_kind, row.dhe_version),
    // a pro edge's workspaces' homes, as SmartHome IDs the caller may use
    work_homes: workHomes,
    work_homes_at: (row.work_homes_at as string) ?? null,
    edge_id: (row.edge_id as string) ?? null,
    home_id: (row.home_id as string) ?? null,
    machine_id: (row.machine_id as string) ?? null,
    hostname: (row.hostname as string) ?? null,
    dhe_version: (row.dhe_version as string) ?? null,
    status: (row.status as string) ?? null,
    last_telemetry_at: (row.last_telemetry_at as string) ?? null,
    linked_at: (row.linked_at as string) ?? null,
  };
}

const handle = async (event: AppSyncResolverEvent<Args>) => {
  await edgeTables();
  if (!DEVICE_CODES_TABLE || !DIGITALHOME_TABLE || !EDGE_REGISTRY_TABLE) {
    throw new Error("Server misconfigured");
  }

  const identity = event.identity as AppSyncIdentityCognito | undefined;
  if (!identity?.sub) throw new Error("Unauthenticated");
  const sub = identity.sub;
  const isAdmin = (identity.groups || []).includes(ADMIN_GROUP);
  // Amplify Gen 2's Lambda resolver passes the operation name at the TOP LEVEL
  // as `event.fieldName` (from ctx.stash) and does NOT populate `event.info`.
  // Fall back to `event.info?.fieldName` so direct/test invokes still work.
  const field =
    (event as unknown as { fieldName?: string }).fieldName ??
    event.info?.fieldName;

  // ─── Edge-registry operations (no device_code) ──────────────────────────
  if (field === "listMyEdges") {
    const res = await ddb.send(
      new QueryCommand({
        TableName: EDGE_REGISTRY_TABLE,
        IndexName: "byOwner",
        KeyConditionExpression: "linked_by_cognito_sub = :s",
        ExpressionAttributeValues: marshall({ ":s": sub }),
      })
    );
    const rows = (res.Items || []).map((i) => unmarshall(i));
    const homes = rows.some((r) => Array.isArray(r.work_homes) && r.work_homes.length) ? await allHomes() : [];
    const username = (identity as { username?: string }).username;
    return rows.map((r) => toEdgeSummary(r, workHomesFor(r.work_homes, homes, { sub, username, admin: isAdmin })));
  }

  if (field === "linkEdgeToHome") {
    const edgeId = (event.arguments.edge_id || "").trim();
    if (!edgeId) throw new Error("edge_id is required");
    const got = await ddb.send(
      new GetItemCommand({
        TableName: EDGE_REGISTRY_TABLE,
        Key: marshall({ edge_id: edgeId }),
      })
    );
    if (!got.Item) throw new Error("Edge not found");
    const edge = unmarshall(got.Item);
    // Must own the edge (registered it) or be an admin.
    if (!isAdmin && edge.linked_by_cognito_sub !== sub) {
      throw new Error("Not authorized for that edge");
    }

    const homeId = (event.arguments.home_id || "").trim();
    if (homeId) {
      if (!(await callerOwnsHome(sub, isAdmin, homeId))) {
        throw new Error("Not authorized for that home");
      }
      await ddb.send(
        new UpdateItemCommand({
          TableName: EDGE_REGISTRY_TABLE,
          Key: marshall({ edge_id: edgeId }),
          UpdateExpression: "SET home_id = :h",
          ExpressionAttributeValues: marshall({ ":h": homeId }),
        })
      );
      edge.home_id = homeId;
    } else {
      // Unassign — REMOVE the attribute so the byHomeId GSI drops it (a null
      // GSI key is not allowed; absence makes it a sparse-index no-op).
      await ddb.send(
        new UpdateItemCommand({
          TableName: EDGE_REGISTRY_TABLE,
          Key: marshall({ edge_id: edgeId }),
          UpdateExpression: "REMOVE home_id",
        })
      );
      edge.home_id = null;
    }
    return toEdgeSummary(edge);
  }

  // ─── Device-code operations (require a user_code) ───────────────────────
  const userCode = (event.arguments.user_code || "").trim().toUpperCase();
  if (!userCode) throw new Error("user_code is required");

  const pending = await findByUserCode(userCode);
  if (!pending) throw new Error("No pending device found for that code");

  if (field === "describeDeviceCode") {
    const di = pending.device_info || {};
    return {
      status: pending.status,
      hostname: di.hostname ?? null,
      lan_ip: di.lan_ip ?? null,
      dhe_version: di.dhe_version ?? null,
      edge_kind: kindOf(di.edge_kind, di.dhe_version),
      machine_id: di.machine_id ?? null,
    };
  }

  if (pending.status !== "pending") {
    throw new Error(`Device code already ${pending.status}`);
  }

  const nowIso = new Date().toISOString();

  if (field === "denyDeviceCode") {
    await ddb.send(
      new UpdateItemCommand({
        TableName: DEVICE_CODES_TABLE,
        Key: marshall({ device_code: pending.device_code }),
        UpdateExpression: "SET #s = :denied",
        ConditionExpression: "#s = :pending",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: marshall({
          ":denied": "denied",
          ":pending": "pending",
        }),
      })
    );
    return { status: "denied", home_id: null };
  }

  if (field === "approveDeviceCode") {
    // Home is OPTIONAL (two-step). If given, the caller must own it.
    const homeId = (event.arguments.home_id || "").trim();
    if (homeId && !(await callerOwnsHome(sub, isAdmin, homeId))) {
      throw new Error("Not authorized for that home");
    }
    const sets = [
      "#s = :approved",
      "approved_by_sub = :sub",
      "approved_at = :now",
    ];
    const values: Record<string, unknown> = {
      ":approved": "approved",
      ":sub": sub,
      ":now": nowIso,
      ":pending": "pending",
    };
    if (homeId) {
      sets.push("home_id = :home");
      values[":home"] = homeId;
    }
    await ddb.send(
      new UpdateItemCommand({
        TableName: DEVICE_CODES_TABLE,
        Key: marshall({ device_code: pending.device_code }),
        UpdateExpression: `SET ${sets.join(", ")}`,
        ConditionExpression: "#s = :pending",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: marshall(values),
      })
    );
    return { status: "approved", home_id: homeId || null };
  }

  throw new Error(`Unsupported field: ${field}`);
};

// claude.ai's token (dhc-claude, darkfactory ADR 0022) is refused here: no tool uses it.
export const handler = noChat("Linking an edge", handle);
