// edgeNetwork — a home's network for its devops edge (darkfactory ADR 0032).
// Auth: Bearer device_token. Only the home the edge is LINKED to: a scan of a
// LAN says what is on that home's network, so the linking person's other homes
// (which a pro edge may reach) are refused.
//
//   POST /edge/v1/network/scan { homeId, at?, devices: [{ ip, mac?, vendor?, hostname?, ports?, role? }] }
//        → { status: ok, at, devices }   (the latest scan replaces the one before)
//   POST /edge/v1/network/get  { homeId[, id] }
//        → the network of the live configuration (or a version/option): devices, addresses, reservations, findings
//
//   401 invalid/expired token · 410 revoked · 403 not this edge's home · 400 bad request

import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from "aws-lambda";
import { extractBearer, json, parseJsonBody } from "../edge-shared/http";
import { EDGE_REGISTRY_TABLE, verifyDeviceToken } from "../edge-shared/registry";
import { Forbidden, homeForEdge } from "../configurations-shared/access";
import { BadRequest } from "../configurations-shared/rules";
import { network, saveScan } from "../configurations-shared/network";

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  if (!EDGE_REGISTRY_TABLE || !process.env.STORAGE_BUCKET_NAME) return json(500, { error: "server_misconfigured" });
  const verified = await verifyDeviceToken(extractBearer(event));
  if (verified.ok === false) {
    return verified.reason === "revoked" ? json(410, { error: "revoked" }) : json(401, { error: "invalid_token" });
  }
  const body = parseJsonBody<Record<string, unknown>>(event) || {};
  const path = event.rawPath || event.requestContext?.http?.path || "";
  const route = path.split("/network/")[1] ?? "";
  try {
    const home = await homeForEdge(body.homeId, verified.row);
    if (home.smartHomeId !== verified.row.home_id) throw new Forbidden("Only the home this edge is linked to");
    const by = `edge:${verified.row.edge_id}`;
    if (route === "scan") return json(200, await saveScan(home.homeId!, body, by));
    if (route === "get") return json(200, await network(home.homeId!, { id: body.id, scan: false }));
    return json(404, { error: "not_found" });
  } catch (err) {
    if (err instanceof BadRequest) return json(400, { error: "invalid_request", description: err.message });
    if (err instanceof Forbidden) return json(403, { error: "forbidden" });
    console.error("[edgeNetwork] failed", { edge: verified.row.edge_id, path, err });
    return json(500, { error: "server_error" });
  }
};
