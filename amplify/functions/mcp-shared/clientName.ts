import {
  CognitoIdentityProviderClient,
  DescribeUserPoolClientCommand,
} from "@aws-sdk/client-cognito-identity-provider";

/**
 * Which app client issued a caller's token, looked up in the user pool by
 * the token's client id (an access token names it in `client_id`, an ID
 * token in `aud`), cached per container.
 *
 * claude.ai's client (`dhc-claude`, darkfactory ADR 0022) reaches the
 * homes as the person, through the MCP server's tools. The
 * functions refuse it what no tool offers, so the token cannot be used to do
 * more than the tools do: the tools are the first line, this is the second.
 *
 * It FAILS CLOSED (as Maker-5's, after its audit of 2026-11-30): when the client cannot be told
 * (the lookup failed, the token names none), the caller is "unknown" and is
 * treated as the chat would be. A Cognito hiccup then makes the site refuse
 * changes for a moment; it never hands a chat token everything. Only an
 * answer is cached, never a failure.
 */

export const CHAT_CLIENT_NAME = "dhc-claude";
export type ClientKind = "site" | "chat" | "unknown";
export type Describe = (userPoolId: string, clientId: string) => Promise<string | null>;

const idp = new CognitoIdentityProviderClient({});
const names = new Map<string, string | null>();

const describe: Describe = async (userPoolId, clientId) =>
  (await idp.send(new DescribeUserPoolClientCommand({ UserPoolId: userPoolId, ClientId: clientId }))).UserPoolClient?.ClientName ?? null;

/** For the tests: forget what was looked up. */
export const forgetClients = () => names.clear();

export async function clientKindOf(identity: unknown, lookup: Describe = describe): Promise<ClientKind> {
  const cognito = identity as { claims?: Record<string, unknown>; issuer?: string } | undefined;
  const claims = cognito?.claims ?? {};
  const clientId = (claims.client_id ?? claims.aud) as string | undefined;
  const userPoolId = String(cognito?.issuer ?? claims.iss ?? "").split("/").pop();
  if (!clientId || !userPoolId) return "unknown";
  if (!names.has(clientId)) {
    try {
      names.set(clientId, await lookup(userPoolId, clientId));
    } catch {
      return "unknown";
    }
  }
  const name = names.get(clientId);
  if (!name) return "unknown";
  return name === CHAT_CLIENT_NAME ? "chat" : "site";
}

/** Throws, with a message a caller may see, unless the call comes from the site's own client. */
export async function refuseChat(identity: unknown, what: string, lookup?: Describe): Promise<void> {
  const kind = await clientKindOf(identity, lookup);
  if (kind === "chat") throw new Error(`${what} is not done from a chat. Do it on the site.`);
  if (kind === "unknown") throw new Error("Which app this comes from could not be told just now. Try again in a moment.");
}

/**
 * A resolver that no tool uses, refused to claude.ai's token outright
 * (darkfactory ADR 0022): the tools are the first line, this is the second.
 */
export function noChat<E extends { identity?: unknown }, A extends unknown[], R>(
  what: string,
  fn: (event: E, ...rest: A) => Promise<R>,
): (event: E, ...rest: A) => Promise<R> {
  return async (event, ...rest) => {
    await refuseChat(event.identity, what);
    return fn(event, ...rest);
  };
}
