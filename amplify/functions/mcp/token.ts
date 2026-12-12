import { createPublicKey, createVerify } from "node:crypto";

/**
 * Checking a Cognito access token (darkfactory ADR 0022; as Maker-5 and OntoVibeShift), with no library: RS256 against
 * the pool's published keys, then the claims. The token is the person's own,
 * and the server passes it on to AppSync, where every existing rule applies;
 * this check only decides whether the call reaches the tools at all.
 */

export interface Jwk {
  kid: string;
  kty: string;
  n: string;
  e: string;
  alg?: string;
}

export interface AccessClaims {
  sub: string;
  username?: string;
  client_id: string;
  scope?: string;
  token_use: string;
  iss: string;
  exp: number;
  "cognito:groups"?: string[] | string;
}

export class TokenRefused extends Error {}

const b64url = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

export function verifyAccessToken(
  token: string,
  keys: readonly Jwk[],
  expect: { issuer: string; scope: string; now?: number }
): AccessClaims {
  const parts = token.split(".");
  if (parts.length !== 3) throw new TokenRefused("not a token");
  let header: { kid?: string; alg?: string };
  let claims: AccessClaims;
  try {
    header = JSON.parse(b64url(parts[0]).toString("utf8"));
    claims = JSON.parse(b64url(parts[1]).toString("utf8"));
  } catch {
    throw new TokenRefused("not a token");
  }
  if (header.alg !== "RS256") throw new TokenRefused("unexpected algorithm");
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new TokenRefused("unknown key");
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${parts[0]}.${parts[1]}`);
  const key = createPublicKey({ key: { kty: jwk.kty, n: jwk.n, e: jwk.e }, format: "jwk" });
  if (!verifier.verify(key, b64url(parts[2]))) throw new TokenRefused("bad signature");

  const now = Math.floor((expect.now ?? Date.now()) / 1000);
  if (claims.iss !== expect.issuer) throw new TokenRefused("another issuer");
  if (claims.token_use !== "access") throw new TokenRefused("not an access token");
  if (typeof claims.exp !== "number" || claims.exp <= now) throw new TokenRefused("expired");
  if (!String(claims.scope ?? "").split(" ").includes(expect.scope)) throw new TokenRefused("missing scope");
  if (!claims.client_id) throw new TokenRefused("no client");
  return claims;
}
