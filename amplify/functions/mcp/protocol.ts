/**
 * The MCP server's wire (darkfactory ADR 0022): OAuth discovery documents and JSON-RPC,
 * stateless, one answer per request. Pure, so it is tested by `node --test`.
 *
 * claude.ai finds the sign-in through the protected-resource metadata
 * (RFC 9728) that a 401 points to, then the authorization server's metadata
 * (RFC 8414). Cognito publishes OpenID discovery but not every field claude.ai
 * reads, above all `code_challenge_methods_supported`, so this server serves
 * the authorization-server metadata itself: Cognito's own endpoints, named.
 * The person signs in at Cognito; nothing here sees a password.
 */

/** The MCP revisions this server answers; the newest is offered by default. */
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;

export const SCOPE_NAME = "use";

export interface Places {
  /** `https://<this function's host>`, from the request. */
  base: string;
  /** The user pool's sign-in domain: `https://auth.digitalhome.cloud` (ADR 0015), `https://stage-auth.…` on stage. */
  authDomain: string;
  /**
   * claude.ai's one app client in the user pool, `dhc-claude`, public (no
   * secret). With it, registration is offered (ADR 0022).
   */
  clientId?: string;
}

/** Where claude.ai and claude.com send the sign-in back: the client's only callbacks. */
export const CLAUDE_CALLBACKS = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"] as const;

/** The URL a person enters in claude.ai, and the OAuth resource it names. */
export const resourceOf = (p: Places) => `${p.base}/mcp`;
/** The scope a token must carry: the resource server's, named like it. */
export const scopeOf = (p: Places) => `${resourceOf(p)}/${SCOPE_NAME}`;

export function protectedResource(p: Places) {
  return {
    resource: resourceOf(p),
    authorization_servers: [p.base],
    scopes_supported: [scopeOf(p), "openid", "email"],
    bearer_methods_supported: ["header"],
    resource_name: "digitalhome.cloud",
  };
}

export function authorizationServer(p: Places) {
  return {
    issuer: p.base,
    authorization_endpoint: `${p.authDomain}/oauth2/authorize`,
    token_endpoint: `${p.authDomain}/oauth2/token`,
    revocation_endpoint: `${p.authDomain}/oauth2/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    // A public client (ADR 0022): PKCE instead of a secret.
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [scopeOf(p), "openid", "email"],
    ...(p.clientId ? { registration_endpoint: `${p.base}/register` } : {}),
  };
}

/** A registration request larger than this is not one. */
export const REGISTRATION_MAX = 8192;

/**
 * Dynamic client registration (RFC 7591), answered with the one client there
 * is (ADR 0022).
 *
 * Cognito registers no clients on request, so nothing is minted: every
 * claude.ai that asks is told the same public client id. That is safe
 * because of what the client is: its only callbacks are claude.ai's and
 * claude.com's, so a sign-in through it can only ever be handed to Claude,
 * and Claude then holds a token of the person who signed in, acting as them.
 * A request that names any other callback is refused, so no one is told the
 * id for a flow that could not work anyway.
 */
export function register(p: Places, raw: string): { status: number; body: Record<string, unknown> } {
  const bad = (error: string, description: string) => ({ status: 400, body: { error, error_description: description } });
  if (!p.clientId) return { status: 404, body: { error: "not_found" } };
  if (raw.length > REGISTRATION_MAX) return bad("invalid_client_metadata", "The request is too large.");
  let req: unknown;
  try {
    req = JSON.parse(raw);
  } catch {
    return bad("invalid_client_metadata", "The request is not JSON.");
  }
  if (!req || typeof req !== "object" || Array.isArray(req)) return bad("invalid_client_metadata", "The request is not an object.");
  const r = req as Record<string, unknown>;
  const uris = r.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.some((u) => typeof u !== "string")) {
    return bad("invalid_redirect_uri", "redirect_uris is required.");
  }
  if (uris.some((u) => !(CLAUDE_CALLBACKS as readonly string[]).includes(u as string))) {
    return bad("invalid_redirect_uri", "This server signs in for claude.ai and claude.com only.");
  }
  if (r.token_endpoint_auth_method !== undefined && r.token_endpoint_auth_method !== "none") {
    return bad("invalid_client_metadata", 'The client is public: token_endpoint_auth_method is "none".');
  }
  return {
    status: 201,
    body: {
      client_id: p.clientId,
      client_id_issued_at: 0,
      client_name: typeof r.client_name === "string" ? r.client_name.slice(0, 100) : "claude.ai",
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: [scopeOf(p), "openid", "email"].join(" "),
    },
  };
}

/** The WWW-Authenticate a 401 carries, so claude.ai can find the sign-in. */
export const challenge = (p: Places, error?: string) =>
  `Bearer resource_metadata="${p.base}/.well-known/oauth-protected-resource", scope="${scopeOf(p)}"` +
  (error ? `, error="${error}"` : "");

/* -- JSON-RPC --------------------------------------------------------------- */

export interface Rpc {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export const result = (id: Rpc["id"], value: unknown) => ({ jsonrpc: "2.0", id: id ?? null, result: value });
export const failure = (id: Rpc["id"], code: number, message: string) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: { code, message },
});

export const INSTRUCTIONS =
  "dhc: the person's digital homes on digitalhome.cloud. Each home has a digital twin: its live " +
  "configuration, an RDF graph (the A-Box) of its building, rooms and areas, electrical installation " +
  "and devices, typed by the DHC ontology (the T-Box: dhc, rec, brick). Homes belong to an " +
  "organisation, which keeps one catalogue of device articles for all its homes; each home has its " +
  "devices, places and labels (the inventory).\n\n" +
  "Answer from the twin: start with homes, then home for a summary, find and describe for what is in " +
  "it, concept for what a class means. Say which version of the configuration you read. Quote IRIs " +
  "only when asked.\n\n" +
  "Changing: every write tool says what it changes. Before calling one, show the person exactly what " +
  "will change and wait for their yes. A change to the configuration is saved as a planning option, " +
  "never straight into the live one; making an option live (promote_option) is for professional " +
  "plans and admins, others promote it on the site. Nothing here deletes from the live twin.\n\n" +
  "Spaces (buildings, outdoor areas, levels, rooms): read them with spaces, ask spatial_types what may " +
  "go where, and change them with add_space, change_space, remove_space or change_spaces (a whole house " +
  "at once). These follow the ontology's rules; never write rooms as Turtle with save_option.\n\n" +
  "The ontology: when the person needs a term it lacks (look with concept first), draft the new terms " +
  "as Turtle and, after their yes, send them with propose_terms. That is a proposal to the people who " +
  "keep the ontology, not a change: never use a proposed term in a configuration until it is added.\n\n" +
  'When the person writes "dhc hello": call hello and greet them by their first name, then say in one ' +
  'sentence what you can do with their homes. When they write "dhc setup": call setup and walk ' +
  "through its steps one at a time.\n\n" +
  "Speak plainly; keep ids, IRIs and tool names out of your answers unless asked.";

export function initialize(id: Rpc["id"], params: Record<string, unknown> | undefined, version: string) {
  const asked = String(params?.protocolVersion ?? "");
  const protocolVersion = (PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : PROTOCOL_VERSIONS[0];
  return result(id, {
    protocolVersion,
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: "dhc", title: "digitalhome.cloud", version },
    instructions: INSTRUCTIONS,
  });
}
