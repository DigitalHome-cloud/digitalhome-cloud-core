// Who may read and change a home's configurations and vault (ADRs 0018,
// 0019): its owners and dhc-admins through AppSync; through an edge, the home
// the edge is linked to and every home of the person who linked it (as
// edgeHomes lists them). The home is found by its meaningless homeId.

import { DynamoDBClient, GetItemCommand } from "@aws-sdk/client-dynamodb";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import { ensureHomeId, findByHomeId, mayUse, type HomeRow } from "../home-id/home-id";
import { BadRequest, homeId as checkHomeId } from "./rules";

let ddb: { send(command: any): Promise<any> } = new DynamoDBClient({});
/** Tests only. */
export const useDdb = (client: { send(command: any): Promise<any> }) => { ddb = client; };

const TABLE = () => process.env.DIGITALHOME_TABLE_NAME!;

export class Forbidden extends Error {}

export async function homeFor(id: unknown): Promise<HomeRow> {
  const home = await findByHomeId(ddb, TABLE(), checkHomeId(id));
  if (!home) throw new BadRequest(`no home ${id}`);
  return home;
}

/** A signed-in person (AppSync identity). */
export async function homeForPerson(id: unknown, who: { sub?: string; username?: string; groups?: string[] }): Promise<HomeRow> {
  const home = await homeFor(id);
  if (!mayUse(home, who)) throw new Forbidden("Not authorized");
  return home;
}

/** A linked edge (its registry row). */
export async function homeForEdge(id: unknown, edge: { linked_by_cognito_sub?: string; home_id?: string }): Promise<HomeRow> {
  const home = await homeFor(id);
  const sub = edge.linked_by_cognito_sub || "";
  if (!(home.smartHomeId === edge.home_id || (sub && (home.owners || []).includes(sub)))) throw new Forbidden("Not authorized");
  return home;
}

/**
 * The one home a devops edge is linked to, from its token (its registry row's
 * home_id, a SmartHome ID), with its homeId minted if it had none: the edge
 * names no home. A home it does name must be that one.
 */
export async function linkedHomeOfEdge(edge: { home_id?: string | null }, named?: unknown): Promise<HomeRow> {
  if (!edge.home_id) throw new Forbidden("This edge is linked to no home yet");
  const got = await ddb.send(new GetItemCommand({ TableName: TABLE(), Key: marshall({ smartHomeId: edge.home_id }) }));
  if (!got.Item) throw new Forbidden("The home this edge is linked to is gone");
  const home = unmarshall(got.Item) as HomeRow;
  await ensureHomeId(ddb as never, TABLE(), home);
  if (named !== undefined && named !== null && named !== "" && named !== home.homeId && named !== home.smartHomeId) {
    throw new Forbidden("Only the home this edge is linked to");
  }
  return home;
}
