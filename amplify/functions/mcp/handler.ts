import type { LambdaFunctionURLEvent, LambdaFunctionURLResult } from "aws-lambda";
import {
  AdminGetUserCommand,
  CognitoIdentityProviderClient,
  DescribeUserPoolClientCommand,
  ListUserPoolClientsCommand,
} from "@aws-sdk/client-cognito-identity-provider";

import { authorizationServer, challenge, failure, initialize, protectedResource, register, result, scopeOf } from "./protocol";
import type { Places, Rpc } from "./protocol";
import { TokenRefused, verifyAccessToken } from "./token";
import type { AccessClaims, Jwk } from "./token";
import { callTool, firstNameOf, toolList } from "./tools";
import type { Port } from "./tools";
import { CHAT_CLIENT_NAME } from "../mcp-shared/clientName";

/**
 * The MCP server for claude.ai (darkfactory ADR 0022): a person's homes and
 * their twins, built as Maker-5's and OntoVibeShift's are: stateless
 * streamable HTTP, one JSON answer per POST, behind a Function URL with no
 * AWS auth of its own.
 *
 * The boundary is the token. A request without a valid Cognito access token,
 * issued to claude.ai's client (`dhc-claude`) with this resource's scope, gets
 * a 401 that tells claude.ai where to sign in, and nothing else. With one,
 * the tools call AppSync AS THE PERSON, with that same token: the claude.ai
 * user is the DHC user, and the server holds no rights of its own.
 */

const REGION = process.env.AWS_REGION!;
const USER_POOL_ID = process.env.USER_POOL_ID!;
const AUTH_DOMAIN = process.env.AUTH_DOMAIN!;
const APPSYNC_URL = process.env.APPSYNC_URL!;
const SITE_URL = process.env.SITE_URL || "https://portal.digitalhome.cloud/";
const VERSION = process.env.DHC_MCP_VERSION || "1";
const ISSUER = `https://cognito-idp.${REGION}.amazonaws.com/${USER_POOL_ID}`;
/** Presigned links of the configurations bucket only. */
const S3_HOST = /\.s3[.-]([a-z0-9-]+\.)?amazonaws\.com$/;
const GRAPH_MAX = 8 * 1024 * 1024;

const idp = new CognitoIdentityProviderClient({});
let keys: Jwk[] | null = null;
const clientNames = new Map<string, string | null>();
let claudeClient: Promise<string | undefined> | null = null;

/**
 * claude.ai's public client's id, found by its name and kept for the life of
 * this instance. Looked up, not passed in: an environment variable naming the
 * client would make the function depend on it and close a loop.
 */
function claudeClientId(): Promise<string | undefined> {
  claudeClient ??= (async () => {
    let next: string | undefined;
    do {
      const r = await idp.send(new ListUserPoolClientsCommand({ UserPoolId: USER_POOL_ID, MaxResults: 60, NextToken: next }));
      const hit = r.UserPoolClients?.find((c) => c.ClientName === CHAT_CLIENT_NAME);
      if (hit?.ClientId) return hit.ClientId;
      next = r.NextToken;
    } while (next);
    return undefined;
  })().catch((err: unknown) => {
    console.error("[mcp] the claude.ai client could not be found", (err as Error).name);
    claudeClient = null;
    return undefined;
  });
  return claudeClient;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): LambdaFunctionURLResult => ({
  statusCode: status,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  body: JSON.stringify(body),
});

async function jwks(): Promise<Jwk[]> {
  if (keys) return keys;
  const r = await fetch(`${ISSUER}/.well-known/jwks.json`);
  if (!r.ok) throw new Error("The user pool's keys could not be read.");
  keys = ((await r.json()) as { keys: Jwk[] }).keys;
  return keys;
}

async function clientName(clientId: string): Promise<string | null> {
  if (clientNames.has(clientId)) return clientNames.get(clientId) ?? null;
  const r = await idp.send(new DescribeUserPoolClientCommand({ UserPoolId: USER_POOL_ID, ClientId: clientId }));
  const name = r.UserPoolClient?.ClientName ?? null;
  clientNames.set(clientId, name);
  return name;
}

async function authenticate(event: LambdaFunctionURLEvent, places: Places): Promise<{ token: string; claims: AccessClaims }> {
  const header = event.headers?.authorization ?? event.headers?.Authorization ?? "";
  const token = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim();
  if (!token) throw new TokenRefused("no token");
  let claims: AccessClaims;
  try {
    claims = verifyAccessToken(token, await jwks(), { issuer: ISSUER, scope: scopeOf(places) });
  } catch (err) {
    if (err instanceof TokenRefused && err.message === "unknown key") keys = null; // the pool rotated: read again next time
    throw err;
  }
  if ((await clientName(claims.client_id)) !== CHAT_CLIENT_NAME) throw new TokenRefused("another client");
  return { token, claims };
}

const s3Url = (url: string): URL => {
  const u = new URL(url);
  if (u.protocol !== "https:" || !S3_HOST.test(u.hostname)) throw new Error("Not a link of the home's storage.");
  return u;
};

function portFor(token: string, claims: AccessClaims): Port {
  let user: Promise<Record<string, string>> | null = null;
  const attributes = () =>
    (user ??= idp
      .send(new AdminGetUserCommand({ UserPoolId: USER_POOL_ID, Username: claims.username ?? claims.sub }))
      .then((u) => Object.fromEntries((u.UserAttributes ?? []).map((a) => [a.Name ?? "", a.Value ?? ""])))
      .catch((): Record<string, string> => ({})));
  const g = claims["cognito:groups"];
  return {
    site: SITE_URL,
    groups: Array.isArray(g) ? g : g ? [g] : [],
    async gql(query, variables) {
      const r = await fetch(APPSYNC_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: token },
        body: JSON.stringify({ query, variables: variables ?? {} }),
      });
      const body = (await r.json().catch(() => ({}))) as { data?: unknown; errors?: { message?: string }[] };
      if (Array.isArray(body.errors) && body.errors.length) {
        throw new Error(body.errors.map((e) => e.message ?? "refused").join("; "));
      }
      if (!r.ok || !body.data) throw new Error("The home could not be read.");
      return body.data as never;
    },
    async person() {
      const a = await attributes();
      return { email: a.email || undefined, name: firstNameOf(a) };
    },
    async text(url) {
      const r = await fetch(s3Url(url), { redirect: "error" });
      if (!r.ok) throw new Error("The configuration could not be read.");
      const text = await r.text();
      if (text.length > GRAPH_MAX) throw new Error("The configuration is too large to read here.");
      return text;
    },
    async bytes(url, max) {
      const r = await fetch(s3Url(url), { redirect: "error" });
      if (!r.ok) throw new Error("The photo could not be read.");
      const size = Number(r.headers.get("content-length") ?? 0);
      if (size > max) throw new Error(`The photo is ${Math.round(size / 1e6)} MB; at most ${Math.round(max / 1e6)} MB is shown here.`);
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > max) throw new Error(`The photo is too large to show here.`);
      return { data: buf.toString("base64"), mimeType: r.headers.get("content-type") ?? "image/jpeg" };
    },
    async put(url, body) {
      const r = await fetch(s3Url(url), { method: "PUT", body, headers: { "Content-Type": "text/turtle" }, redirect: "error" });
      if (!r.ok) throw new Error("The option could not be stored.");
    },
  };
}

async function rpc(message: Rpc, port: Port) {
  const { id, method, params } = message;
  switch (method) {
    case "initialize":
      return initialize(id, params, VERSION);
    case "ping":
      return result(id, {});
    case "tools/list":
      return result(id, { tools: toolList() });
    case "tools/call":
      return result(id, await callTool(String(params?.name ?? ""), (params?.arguments as Record<string, unknown>) ?? {}, port));
    default:
      return failure(id, -32601, `No method ${method}.`);
  }
}

export const handler = async (event: LambdaFunctionURLEvent): Promise<LambdaFunctionURLResult> => {
  const host = event.requestContext.domainName;
  const places: Places = { base: `https://${host}`, authDomain: AUTH_DOMAIN };
  const method = event.requestContext.http.method;
  const path = event.rawPath.replace(/\/+$/, "") || "/";

  if (method === "GET" && (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp")) {
    return json(200, protectedResource(places));
  }
  if (method === "GET" && (path === "/.well-known/oauth-authorization-server" || path === "/.well-known/openid-configuration")) {
    return json(200, authorizationServer({ ...places, clientId: await claudeClientId() }));
  }
  if (path === "/register") {
    if (method !== "POST") return json(405, { error: "method_not_allowed" }, { Allow: "POST" });
    const raw = event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64").toString("utf8") : event.body ?? "";
    const out = register({ ...places, clientId: await claudeClientId() }, raw);
    return json(out.status, out.body);
  }
  if (path !== "/mcp") return json(404, { error: "not_found" });
  if (method !== "POST") return json(405, { error: "method_not_allowed" }, { Allow: "POST" });

  let who: { token: string; claims: AccessClaims };
  try {
    who = await authenticate(event, places);
  } catch (err) {
    const known = err instanceof TokenRefused;
    if (!known) console.error("[mcp] authentication failed", (err as Error).name);
    return json(401, { error: "invalid_token" }, { "WWW-Authenticate": challenge(places, known ? "invalid_token" : undefined) });
  }

  let message: Rpc;
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64").toString("utf8") : event.body ?? "";
    message = JSON.parse(raw);
  } catch {
    return json(400, failure(null, -32700, "Not JSON."));
  }
  if (Array.isArray(message) || message?.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return json(400, failure(null, -32600, "One JSON-RPC 2.0 message per request."));
  }
  if (message.id === undefined) return { statusCode: 202, body: "" };

  const out = await rpc(message, portFor(who.token, who.claims));
  console.log(JSON.stringify({ mcp: message.method, tool: message.params?.name, sub: who.claims.sub }));
  return json(200, out);
};
