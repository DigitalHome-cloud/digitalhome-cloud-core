// The MCP server for claude.ai (darkfactory ADR 0022). Every name, number and
// address is invented.
import { createSign, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";

import { CLAUDE_CALLBACKS, INSTRUCTIONS, authorizationServer, challenge, initialize, protectedResource, register, scopeOf } from "../../amplify/functions/mcp/protocol.ts";
import { TokenRefused, verifyAccessToken } from "../../amplify/functions/mcp/token.ts";
import { TOOLS, TURTLE_MAX, callTool, conceptsFor, toolList } from "../../amplify/functions/mcp/tools.ts";
import { census, describe as describeIri, find, parse, rooms } from "../../amplify/functions/mcp/graph.ts";
import { CHAT_CLIENT_NAME, clientKindOf, forgetClients, noChat } from "../../amplify/functions/mcp-shared/clientName.ts";
import { CHAT_FIELDS } from "../../amplify/functions/configurations/handler.ts";
import { CHAT_OPS } from "../../amplify/functions/inventory/handler.ts";
import { generated } from "../../scripts/mcp-concepts.mjs";
import { applySpatial, choices, readSpatial } from "../../amplify/functions/spatial-shared/spatial.ts";
import fs from "node:fs";

const PLACES = { base: "https://abc.lambda-url.eu-central-1.on.aws", authDomain: "https://stage-auth.example.org" };

describe("discovery and registration", () => {
  it("names the resource and the sign-in domain", () => {
    expect(protectedResource(PLACES).resource).toBe(`${PLACES.base}/mcp`);
    expect(protectedResource(PLACES).resource_name).toBe("digitalhome.cloud");
    const as = authorizationServer(PLACES);
    expect(as.authorization_endpoint).toBe(`${PLACES.authDomain}/oauth2/authorize`);
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
    expect(challenge(PLACES)).toMatch(/resource_metadata="https:\/\/abc\..*\/\.well-known\/oauth-protected-resource"/);
  });
  it("registers claude's callbacks only, with the one public client", () => {
    const p = { ...PLACES, clientId: "client-1" };
    expect(register(p, JSON.stringify({ redirect_uris: [CLAUDE_CALLBACKS[0]] })).body.client_id).toBe("client-1");
    expect(register(p, JSON.stringify({ redirect_uris: ["https://evil.example/cb"] })).status).toBe(400);
    expect(register(PLACES, JSON.stringify({ redirect_uris: [CLAUDE_CALLBACKS[0]] })).status).toBe(404);
  });
  it("introduces itself as dhc, with the hello and the yes-before-a-change rule", () => {
    const r = initialize(1, { protocolVersion: "2025-06-18" }, "1");
    expect(r.result.serverInfo.name).toBe("dhc");
    expect(r.result.protocolVersion).toBe("2025-06-18");
    expect(INSTRUCTIONS).toMatch(/dhc hello/);
    expect(INSTRUCTIONS).toMatch(/wait for their yes/);
  });
});

describe("the token", () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...(publicKey.export({ format: "jwk" })), kid: "k1" };
  const ISSUER = "https://cognito-idp.eu-central-1.amazonaws.com/eu-central-1_EXAMPLE";
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const token = (claims, header = { alg: "RS256", kid: "k1" }) => {
    const head = `${b64(header)}.${b64(claims)}`;
    return `${head}.${createSign("RSA-SHA256").update(head).sign(privateKey).toString("base64url")}`;
  };
  const NOW = 1_800_000_000_000;
  const good = { sub: "u1", client_id: "c1", token_use: "access", iss: ISSUER, exp: NOW / 1000 + 600, scope: `openid ${scopeOf(PLACES)}` };
  const expect_ = { issuer: ISSUER, scope: scopeOf(PLACES), now: NOW };
  it("passes the pool's token for this resource", () => {
    expect(verifyAccessToken(token(good), [jwk], expect_).sub).toBe("u1");
  });
  it("refuses anything else", () => {
    for (const [t, why] of [
      [token({ ...good, exp: NOW / 1000 - 1 }), "expired"],
      [token({ ...good, token_use: "id" }), "not an access token"],
      [token({ ...good, scope: "openid" }), "missing scope"],
      [token(good, { alg: "none", kid: "k1" }), "unexpected algorithm"],
      [token(good).slice(0, -4) + "AAAA", "bad signature"],
    ]) {
      expect(() => verifyAccessToken(t, [jwk], expect_)).toThrow(TokenRefused);
      try { verifyAccessToken(t, [jwk], expect_); } catch (e) { expect((e).message).toBe(why); }
    }
  });
});

const TTL = `
@prefix rec: <https://w3id.org/rec#> . @prefix dhc: <https://digitalhome.cloud/ontology#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> . @prefix ex: <https://digitalhome.cloud/id/h-example01#> .
ex:b a rec:Building ; rdfs:label "House" .
ex:l0 a rec:Level ; rdfs:label "Ground floor" ; rec:isPartOf ex:b .
ex:kitchen a rec:Kitchen ; rdfs:label "Kitchen" ; rec:isPartOf ex:l0 .
ex:cellar a rec:Room ; rdfs:label "Cellar" ; rec:isPartOf ex:l0 .
ex:garden a dhc:OutdoorArea ; rdfs:label "Garden" .
ex:c1 a dhc:Circuit ; rdfs:label "Circuit 1 lights" ; dhc:feeds ex:kitchen .
ex:c2 a dhc:Circuit ; rdfs:label "Circuit 2 sockets" .
`;

describe("the twin", () => {
  const g = parse(TTL);
  it("finds the rooms and areas, with their level, and not the levels", () => {
    const r = rooms(g);
    expect(r.map((x) => x.label)).toEqual(["Cellar", "Garden", "Kitchen"]);
    expect(r.find((x) => x.label === "Kitchen")?.within).toBe("Ground floor");
  });
  it("finds by class, words and predicate", () => {
    expect(find(g, { type: "dhc:Circuit" }).total).toBe(2);
    expect(find(g, { type: "Circuit", text: "sockets" }).things.map((t) => t.label)).toEqual(["Circuit 2 sockets"]);
    expect(find(g, { predicate: "dhc:feeds" }).total).toBe(1);
  });
  it("describes both ways", () => {
    const d = describeIri(g, "https://digitalhome.cloud/id/h-example01#kitchen");
    expect(d.types).toEqual(["rec:Kitchen"]);
    expect(d.pointedAtBy.map((x) => x.p)).toContain("dhc:feeds");
  });
  it("counts what it is made of", () => {
    expect(census(g)[0]).toEqual({ type: "dhc:Circuit", count: 2 });
  });
});

describe("the T-Box", () => {
  it("is in step with schema/tbox", () => {
    expect(fs.readFileSync(new URL("../../amplify/functions/mcp/concepts.generated.ts", import.meta.url), "utf8")).toBe(generated());
  });
  it("tells what a room is", () => {
    const r = conceptsFor("Room");
    expect(r.matches[0].iri).toBe("rec:Room");
    expect(r.matches[0].subclasses.length).toBeGreaterThan(0);
  });
});

/* -- the tools, against a fake AppSync ----------------------------------- */

const SPATIAL = `
@prefix dhc: <https://digitalhome.cloud/ontology#> .
@prefix rec: <https://w3id.org/rec#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
<https://digitalhome.cloud/instance/h-example01/site/site-aaaaaaaa> a dhc:DigitalHome ; rdfs:label "Home" ;
  rec:hasPart <https://digitalhome.cloud/instance/h-example01/building/building-bbbbbbbb> .
<https://digitalhome.cloud/instance/h-example01/building/building-bbbbbbbb> a dhc:RowHouse ; rdfs:label "House" ;
  rec:isPartOf <https://digitalhome.cloud/instance/h-example01/site/site-aaaaaaaa> .
`;

function fakePort(groups = []) {
  const calls = [];
  const puts = [];
  const port = {
    calls, puts, groups, site: "https://stage-portal.example.org/", spatial: SPATIAL,
    async person() { return { name: "Jane" }; },
    async text() { return TTL; },
    async put(_url, body) { puts.push(body); },
    async gql(query, variables = {}) {
      calls.push({ query, variables });
      const enc = (v) => JSON.stringify(JSON.stringify(v)); // AppSync encodes the function's string once more
      if (query.includes("organisations(")) {
        return { organisations: JSON.parse(enc([{ orgId: "o-example001", name: "Personal", role: "admin", homes: [{ homeId: "h-example01", smartHomeId: "DE-12345-EXA1-01", owned: true }] }])) };
      }
      if (query.includes("inventory(") || query.includes("changeInventory(")) {
        const field = query.includes("changeInventory(") ? "changeInventory" : "inventory";
        return { [field]: JSON.parse(enc({ op: variables.op, args: JSON.parse(String(variables.args)) })) };
      }
      if (query.includes("homeConfigurations(")) {
        return { homeConfigurations: { homeId: "h-example01", live: "0002-0000", versions: [{ id: "h-example01-0002-0000", kind: "major" }], options: [{ id: "h-example01-p01", status: "open", version: 3 }] } };
      }
      if (query.includes("homeConfigurationGraph(")) return { homeConfigurationGraph: { url: "https://bucket.s3.eu-central-1.amazonaws.com/x" } };
      if (query.includes("createHomeConfigOption(")) return { createHomeConfigOption: { id: "h-example01-p02", version: 1 } };
      if (query.includes("saveHomeConfigOption(")) {
        return { saveHomeConfigOption: variables.key ? { status: "ok", version: 2, triples: 20 } : { status: "ready", key: "k", url: "https://bucket.s3.eu-central-1.amazonaws.com/s" } };
      }
      if (query.includes("proposeTerms(")) {
        const { checkProposal } = await import("../../amplify/functions/terms-shared/terms.ts");
        const c = checkProposal(variables.turtle);
        return { proposeTerms: JSON.parse(enc(c.ok ? { status: "ok", proposal: { id: "tp-20261209-0a1b2c3d", terms: c.terms, why: variables.why } } : { status: "invalid", problems: c.problems })) };
      }
      if (query.includes("promoteHomeConfigOption(")) return { promoteHomeConfigOption: { status: "ok", version: "0003-0000" } };
      // the configurations function's spaces, on the fake twin (ADR 0025)
      if (query.includes("homeSpaces(")) {
        const tree = readSpatial(port.spatial);
        return { homeSpaces: JSON.parse(enc({ id: variables.id ?? "h-example01-0002-0000", kind: "major", version: "0002-0000", tree, top: choices(tree) })) };
      }
      if (query.includes("importHomeCadastre(")) return { importHomeCadastre: JSON.parse(enc({ status: "ok", option: "h-example01-p02", version: 2, tree: readSpatial(port.spatial), problems: [] })) };
      if (query.includes("homeCadastre(")) {
        return { homeCadastre: JSON.parse(enc({ place: { label: "1 rue Exemple", score: 0.9 }, radius: 75, credit: "PCI", cut: false,
          parcels: [{ ref: "99999000AB0012", name: "AB 12", commune: "Ville-Exemple", m2: 1210, outlines: [[[0, 0], [1, 0], [1, 1]]] }], buildings: [{ id: "batiment.1", m2: 96, outline: [[0, 0], [1, 0], [1, 1]], parcel: "99999000AB0012" }] })) };
      }
      if (query.includes("changeHomeSpaces(")) {
        const r = applySpatial(port.spatial, JSON.parse(String(variables.ops)), { homeId: "h-example01" });
        if (!r.problems.length) port.spatial = r.ttl;
        return { changeHomeSpaces: JSON.parse(enc({ status: r.problems.length ? "invalid" : "ok", option: variables.option ?? "h-example01-p02", version: 2, tree: readSpatial(port.spatial), problems: r.problems })) };
      }
      throw new Error("unexpected query");
    },
  };
  return port;
}
const call = async (name, args, port = fakePort()) => {
  const r = await callTool(name, args, port);
  return { error: r.isError ? r.content[0].text : undefined, out: r.isError ? undefined : JSON.parse(r.content[0].text) };
};

describe("tools", () => {
  it("lists every tool with a closed schema, and marks the changes", () => {
    for (const t of toolList()) expect(t.inputSchema.additionalProperties).toBe(false);
    const writes = TOOLS.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name).sort();
    expect(writes).toEqual(["add_device", "add_space", "apply_template", "baseline_from_capture", "change_board", "change_devices", "change_network", "change_scenario", "change_space", "change_spaces", "comment_capture", "import_cadastre", "link_devices", "propose_terms", "put_in", "remove_space", "save_option", "take_out", "wishes_taken"]);
    for (const t of TOOLS.filter((x) => !x.annotations.readOnlyHint)) expect(t.description).toMatch(/^CHANGES/);
  });
  it("finds a home by SmartHome ID and summarises its twin", async () => {
    const { out } = await call("home", { home: "de-12345-exa1-01" });
    expect(out.live).toBe("0002-0000");
    expect(out.rooms.map((r) => r.label)).toEqual(["Cellar", "Garden", "Kitchen"]);
  });
  it("refuses a home that is not the person's", async () => {
    expect((await call("rooms", { home: "FR-00000-NOPE-01" })).error).toMatch(/No home/);
  });
  it("cuts a large configuration", async () => {
    const { out } = await call("configuration", { home: "h-example01" });
    expect(out.cut).toBe(TTL.length > TURTLE_MAX);
    expect(out.version).toBe("0002-0000");
  });
  it("moves a device in the person's home", async () => {
    const port = fakePort();
    const { out } = await call("put_in", { home: "h-example01", deviceId: "u-1", placeId: "b-1" }, port);
    expect(out).toEqual({ op: "checkIn", args: { homeId: "h-example01", boxId: "b-1", unitId: "u-1" } });
  });
  it("saves a new option from the live configuration, in two steps, never the live one", async () => {
    const port = fakePort();
    const { out } = await call("save_option", { home: "h-example01", turtle: TTL, label: "More sockets" }, port);
    expect(out).toMatchObject({ option: "h-example01-p02", status: "ok" });
    expect(port.puts).toEqual([TTL.trim()]);
    expect(port.calls.some((c) => c.query.includes("promoteHomeConfigOption"))).toBe(false);
    expect((await call("save_option", { home: "h-example01", turtle: "this is not turtle {" })).error).toBeTruthy();
  });
  it("proposes new ontology terms, and says nothing changed yet", async () => {
    const port = fakePort(["dhc-professional"]);
    const ttl = `@prefix dhc: <https://digitalhome.cloud/ontology#> . @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix owl: <http://www.w3.org/2002/07/owl#> .
dhc:HeatPumpCircuitX a owl:Class ; rdfs:label "Heat pump circuit"@en ; rdfs:subClassOf dhc:Circuit .`;
    const ok = (await call("propose_terms", { turtle: ttl, why: "A home with a heat pump needs its own circuit kind." }, port)).out;
    expect(ok).toMatchObject({ status: "ok", proposal: { id: "tp-20261209-0a1b2c3d", terms: [{ term: "dhc:HeatPumpCircuitX", kind: "class" }] } });
    expect(ok.next).toMatch(/nothing is usable until/);
    const bad = (await call("propose_terms", { turtle: ttl.replace("HeatPumpCircuitX", "Circuit"), why: "x" }, port)).out;
    expect(bad.status).toBe("invalid");
    expect(bad.problems.join(" ")).toMatch(/already in the T-Box/);
    expect(INSTRUCTIONS).toMatch(/propose_terms/);
  });
  it("builds spaces by the ontology's rules, by name, into an option", async () => {
    const port = fakePort();
    const types = (await call("spatial_types", { home: "h-example01", under: "House" }, port)).out;
    expect(new Set(types.types.map((t) => t.kind))).toEqual(new Set(["level"]));
    const lvl = (await call("add_space", { home: "h-example01", parent: "House", type: "rec:Level", name: "Ground floor", fields: { "dhc:levelNumber": 0 } }, port)).out;
    expect(lvl).toMatchObject({ status: "ok", option: "h-example01-p02" });
    const room = (await call("add_space", { home: "h-example01", option: "h-example01-p02", parent: "Ground floor", type: "dhc:Kitchen", name: "Kitchen" }, port)).out;
    expect(room.spaces.site.children[0].children[0].children.map((r) => [r.name, r.type])).toEqual([["Kitchen", "dhc:Kitchen"]]);
    const wrong = (await call("add_space", { home: "h-example01", parent: "House", type: "dhc:Kitchen", name: "K" }, port)).out;
    expect(wrong.status).toBe("invalid");
    expect(wrong.problems[0]).toMatch(/takes level/);
    expect((await call("change_space", { home: "h-example01", space: "Nowhere", name: "x" }, port)).error).toMatch(/No space Nowhere/);
    expect(port.calls.some((c) => c.query.includes("promoteHomeConfigOption"))).toBe(false);
  });
  it("names parcels and outlines of the cadastre, and never carries their coordinates", async () => {
    const port = fakePort();
    const found = (await call("cadastre", { home: "h-example01" }, port)).out;
    expect(found.parcels).toEqual([{ parcel: "99999000AB0012", name: "AB 12", commune: "Ville-Exemple", m2: 1210 }]);
    expect(JSON.stringify(found)).not.toMatch(/outline/);
    const { out } = await call("import_cadastre", { home: "h-example01", parcels: ["99999000AB0012"], buildings: [{ id: "batiment.1", building: "House" }] }, port);
    expect(out).toMatchObject({ status: "ok", option: "h-example01-p02" });
    expect(JSON.parse(port.calls.at(-1).variables.pick)).toEqual({ parcels: ["99999000AB0012"],
      buildings: [{ id: "batiment.1", building: "https://digitalhome.cloud/instance/h-example01/building/building-bbbbbbbb" }] });
  });
  it("cannot make an option live, whoever asks: that is approved on the site", async () => {
    const port = fakePort(["dhc-admins", "dhc-professional"]);
    expect(TOOLS.some((t) => t.name === "promote_option")).toBe(false);
    const { out } = await call("save_option", { home: "h-example01", turtle: TTL }, port);
    expect(out.next).toMatch(/approves it on the site/);
    expect(INSTRUCTIONS).toMatch(/Only the person makes an option live/);
    expect(JSON.stringify(toolList()) + INSTRUCTIONS).not.toMatch(/promote_option/);
  });
});

describe("the second line", () => {
  const identity = (clientId) => ({ issuer: "https://cognito-idp.eu-central-1.amazonaws.com/eu-central-1_EXAMPLE", claims: clientId ? { client_id: clientId } : {} });
  const lookup = async (_pool, id) => (id === "chat-1" ? CHAT_CLIENT_NAME : id === "site-1" ? "amplifyAuthUserPoolAppClient" : null);
  it("tells the chat from the site, and fails closed", async () => {
    forgetClients();
    expect(await clientKindOf(identity("chat-1"), lookup)).toBe("chat");
    expect(await clientKindOf(identity("site-1"), lookup)).toBe("site");
    expect(await clientKindOf(identity(), lookup)).toBe("unknown");
  });
  it("lets the chat do what the tools do, and no more", () => {
    expect([...CHAT_OPS].sort()).toEqual(["article", "articles", "box", "boxes", "categories", "checkIn", "checkOut", "linkUnit", "receive", "resolve", "rooms", "unit", "units"]);
    expect(CHAT_FIELDS.has("seedHomeConfiguration")).toBe(false);
    expect(CHAT_FIELDS.has("promoteHomeConfigOption")).toBe(false);
    for (const f of ["homeBoards", "changeHomeBoards", "homeBoardBom", "boardCatalogue", "homeNetwork", "changeHomeNetwork"]) expect(CHAT_FIELDS.has(f)).toBe(true);
  });
  it("noChat wraps a resolver", async () => {
    const fn = noChat("Thing", async () => "done");
    await expect(fn({ identity: identity() })).rejects.toThrow(/could not be told/);
  });
});

describe("a design walk in the chat", () => {
  const H = "h-example01", IRI = `https://digitalhome.cloud/instance/${H}/room/room-kitchen0`;
  const walkOf = (stage, entries) => ({ id: "c-aaaaaaaa", label: "W", status: "submitted", entries: entries.length, stage, withdrawn: false });
  const port = (stage, entries, done) => ({
    async gql(query, v = {}) {
      const a = v.args ? JSON.parse(v.args) : {};
      if (query.includes("changeHomeCapture")) { done.push([v.op, a]); return { changeHomeCapture: { walk: {} } }; }
      if (query.includes("homeCapture(")) return { homeCapture: v.op === "links" ? { walks: [walkOf(stage, entries)] } : { walk: walkOf(stage, entries), id: "c-aaaaaaaa", homeId: H, label: "W", entries, comments: [] } };
      if (query.includes("homeConfigurations(")) return { homeConfigurations: { homeId: H, live: null, versions: [], options: [{ id: `${H}-p01`, label: "O", basedOn: "", status: "open" }, { id: `${H}-p02`, label: "Old", basedOn: "", status: "promoted" }] } };
      if (query.includes("homeBoards(")) return { homeBoards: { devices: [] } };
      return { organisations: JSON.stringify([{ orgId: "o-example001", name: "Personal", role: "admin", homes: [{ homeId: H, smartHomeId: "FR-00000-EXA1-01", owned: true }] }]) };
    },
  });
  const run = (name, args, p) => TOOLS.find((t) => t.name === name).run({ home: H, walk: "c-aaaaaaaa", ...args }, p);
  const wish = { id: "e-1", at: "", kind: "wish", want: "add", room: { iri: IRI, label: "Kitchen" }, functions: [], device: { label: "" }, notes: "An island", photos: [] };
  const size = { id: "e-2", at: "", kind: "measure", room: { iri: IRI, label: "Kitchen" }, functions: [], device: { label: "" }, measures: { length: 5 }, photos: [] };

  it("shows wishes as wishes, never makes a baseline of them, and marks them taken into an open option", async () => {
    const done = [], p = port("design", [wish], done);
    const d = await run("capture_draft", {}, p);
    expect(d.entries[0]).toMatchObject({ kind: "wish", want: "add", notes: "An island" });
    expect(d.next).toMatch(/wishes, not what is there/);
    await expect(run("baseline_from_capture", {}, p)).rejects.toThrow(/holds wishes/);
    await expect(run("wishes_taken", { option: `${H}-p02` }, p)).rejects.toThrow(/no open option/);
    expect(done).toEqual([]);
    await run("wishes_taken", { option: `${H}-p01` }, p);
    expect(done).toEqual([["status", { id: "c-aaaaaaaa", status: "taken", option: `${H}-p01` }]]);
    await expect(run("wishes_taken", { option: `${H}-p01` }, port("observe", [size], done))).rejects.toThrow(/no design walk/);
  });
  it("does not close a walk of measurements nobody has put in", async () => {
    const done = [], p = port("observe", [size], done);
    expect((await run("capture_draft", {}, p)).entries[0]).toMatchObject({ kind: "measure", metres: { length: 5 } });
    expect(await run("baseline_from_capture", {}, p)).toMatchObject({ status: "invalid", problems: [expect.stringMatching(/only holds the spaces themselves/)] });
    expect(done).toEqual([]);
  });
});
