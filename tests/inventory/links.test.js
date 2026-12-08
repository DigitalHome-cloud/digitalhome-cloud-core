import { beforeEach, describe, expect, it, vi } from "vitest";

// The link to Maker-5 (darkfactory ADR 0023), with Maker-5, DynamoDB and
// Secrets Manager faked. Every id is invented.

const rows = new Map();
const secrets = new Map();
const store = {
  applyTwin: vi.fn(), syncedArticles: vi.fn(), markSynced: vi.fn(),
  Refused: class Refused extends Error {},
};

vi.mock("@dlab5/inventory/store", () => store);
vi.mock("@aws-sdk/lib-dynamodb", () => {
  const cmd = (kind) => class { constructor(input) { this.kind = kind; this.input = input; } };
  return {
    DynamoDBDocumentClient: { from: () => ({ send: async (c) => {
      const key = c.input.Key ? `${c.input.Key.orgId}|${c.input.Key.system}` : undefined;
      if (c.kind === "get") return { Item: rows.get(key) };
      if (c.kind === "put") { rows.set(`${c.input.Item.orgId}|${c.input.Item.system}`, c.input.Item); return {}; }
      if (c.kind === "delete") { rows.delete(key); return {}; }
      if (c.kind === "update") { const r = rows.get(key); if (r) Object.assign(r, { lastSync: c.input.ExpressionAttributeValues[":a"], lastResult: c.input.ExpressionAttributeValues[":r"] }); return {}; }
      if (c.kind === "scan") return { Items: [...rows.values()].filter((r) => r.status === "linked") };
    } }) },
    GetCommand: cmd("get"), PutCommand: cmd("put"), DeleteCommand: cmd("delete"), UpdateCommand: cmd("update"), ScanCommand: cmd("scan"),
  };
});
vi.mock("@aws-sdk/client-dynamodb", () => ({ DynamoDBClient: class {} }));
vi.mock("@aws-sdk/client-secrets-manager", () => {
  class ResourceNotFoundException extends Error {}
  class ResourceExistsException extends Error {}
  const cmd = (kind) => class { constructor(input) { this.kind = kind; this.input = input; } };
  return {
    ResourceNotFoundException, ResourceExistsException,
    SecretsManagerClient: class { async send(c) {
      const id = c.input.SecretId ?? c.input.Name;
      if (c.kind === "get") { if (!secrets.has(id)) throw new ResourceNotFoundException(); return { SecretString: secrets.get(id) }; }
      if (c.kind === "create") { if (secrets.has(id)) throw new ResourceExistsException(); secrets.set(id, c.input.SecretString); return {}; }
      if (c.kind === "put") { secrets.set(id, c.input.SecretString); return {}; }
      if (c.kind === "delete") { secrets.delete(id); return {}; }
    } },
    GetSecretValueCommand: cmd("get"), CreateSecretCommand: cmd("create"), PutSecretValueCommand: cmd("put"), DeleteSecretCommand: cmd("delete"),
  };
});

process.env.ORGLINKS_TABLE_NAME = "OrgLinks";
process.env.MAKER5_EDGE_URL = "https://edge.example";
process.env.SECRET_PREFIX = "dhc/test/orglink";
process.env.SITE_URL = "https://portal.example/";

const links = await import("../../amplify/functions/inventory/links.ts");

let calls;
const answer = (routes) => {
  calls = [];
  globalThis.fetch = vi.fn(async (url, init) => {
    const path = url.replace("https://edge.example/edge/v1/", "");
    const body = JSON.parse(init.body);
    calls.push({ path, body, auth: init.headers.authorization });
    const [status, json] = routes[path]?.(body) ?? [404, {}];
    return { status, json: async () => json };
  });
};

beforeEach(() => { rows.clear(); secrets.clear(); vi.clearAllMocks(); });

describe("linking", () => {
  it("asks Maker-5 for a code, keeps the device code secret, collects the token once approved", async () => {
    answer({ device_authorization: () => [200, { device_code: "dev-secret", user_code: "ABCD-EFGH", verification_uri_complete: "https://m5.example/link?user_code=ABCD-EFGH", expires_in: 600 }] });
    const started = await links.startLink("o-example0001", "user:a");
    expect(started).toMatchObject({ status: "pending", userCode: "ABCD-EFGH" });
    expect(JSON.stringify(started)).not.toContain("dev-secret");
    expect(JSON.stringify([...rows.values()])).not.toContain("dev-secret");
    expect(secrets.get("dhc/test/orglink/o-example0001/maker5")).toContain("dev-secret");

    answer({ token: () => [400, { error: "authorization_pending" }] });
    expect((await links.pollLink("o-example0001", "user:a")).status).toBe("pending");

    answer({ token: (b) => b.device_code === "dev-secret" ? [200, { access_token: "tok-1" }] : [400, { error: "expired_token" }] });
    const linked = await links.pollLink("o-example0001", "user:a");
    expect(linked.status).toBe("linked");
    expect(JSON.stringify(linked)).not.toContain("tok-1");
    expect(JSON.parse(secrets.get("dhc/test/orglink/o-example0001/maker5")).token).toBe("tok-1");
  });

  it("forgets a refused link, and unlinking drops the token", async () => {
    answer({ device_authorization: () => [200, { device_code: "d", user_code: "U" }] });
    await links.startLink("o-example0002", "user:a");
    answer({ token: () => [400, { error: "access_denied" }] });
    await expect(links.pollLink("o-example0002", "user:a")).rejects.toThrow(/refused/);
    expect(rows.size).toBe(0);
    expect(secrets.size).toBe(0);
  });
});

describe("syncing", () => {
  const linkUp = (orgId) => {
    rows.set(`${orgId}|maker5`, { orgId, system: "maker5", status: "linked" });
    secrets.set(`dhc/test/orglink/${orgId}/maker5`, JSON.stringify({ token: "tok-1", obtainedAt: new Date().toISOString() }));
  };

  it("takes Maker-5's changes, then sends ours, and marks both", async () => {
    linkUp("o-example0003");
    store.applyTwin.mockResolvedValueOnce({ status: "created", id: "a-dhc0000001" });
    store.syncedArticles.mockResolvedValueOnce([{ id: "a-dhc0000002", updatedAt: "2026-12-08T10:00:00Z", fields: { name: "Example" } }]);
    answer({
      "materials/sync/list": () => [200, { articles: [{ id: "a-m50000001", updatedAt: "2026-12-08T09:00:00Z", fields: { name: "Switch", mpn: "EX-1" } }] }],
      "materials/sync/mark": () => [200, {}],
      "materials/sync/apply": () => [200, { status: "created", id: "a-m50000002" }],
    });
    const r = await links.syncOrg("o-example0003");
    expect(r).toMatchObject({ pulled: 1, pushed: 1, kept: 0, errors: [] });
    expect(calls.every((c) => c.auth === "Bearer tok-1")).toBe(true);
    expect(calls.find((c) => c.path === "materials/sync/mark").body).toMatchObject({ id: "a-m50000001", sentAt: "2026-12-08T09:00:00Z", twin: { id: "a-dhc0000001" } });
    expect(calls.find((c) => c.path === "materials/sync/apply").body.view.url).toBe("https://portal.example/inventory/?tab=catalogue&article=a-dhc0000002");
    expect(store.markSynced).toHaveBeenCalledWith(expect.anything(), "o-example0003", "a-dhc0000002", { system: "maker5", id: "a-m50000002" }, "2026-12-08T10:00:00Z");
    expect(rows.get("o-example0003|maker5").lastResult.pulled).toBe(1);
  });

  it("does not mark what it kept, and records a revoked link", async () => {
    linkUp("o-example0004");
    store.applyTwin.mockResolvedValueOnce({ status: "kept", id: "a-dhc0000003" });
    store.syncedArticles.mockResolvedValueOnce([]);
    answer({ "materials/sync/list": () => [200, { articles: [{ id: "a-m50000003", updatedAt: "x", fields: {} }] }] });
    expect(await links.syncOrg("o-example0004")).toMatchObject({ pulled: 0, kept: 1 });
    expect(calls.some((c) => c.path === "materials/sync/mark")).toBe(false);

    answer({ "materials/sync/list": () => [410, { error: "revoked" }] });
    const r = await links.syncOrg("o-example0004");
    expect(r.errors[0]).toMatch(/link it again/);
  });

  it("the scheduled run goes through every linked organisation", async () => {
    linkUp("o-example0005");
    store.syncedArticles.mockResolvedValue([]);
    answer({ "materials/sync/list": () => [200, { articles: [] }] });
    const all = await links.syncAll();
    expect(Object.keys(all)).toEqual(["o-example0005"]);
  });
});
