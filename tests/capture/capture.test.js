// Recording a home's as-is on a phone (darkfactory ADR 0029): the link is the
// only credential and reaches one home; the draft fills entry by entry; a
// handed-in walk becomes a baseline. Invented homes and devices.
import { beforeEach, describe, expect, it } from "vitest";
import { fakeAws } from "../configurations/fakes.js";
import { CaptureRefused, baselineOps, checkEntry, linkRefusal, withRooms } from "../../amplify/functions/capture-shared/capture.ts";
import { captures, useClients as useCaptures } from "../../amplify/functions/capture-shared/store.ts";
import { useClients as useConfigs, store as configs } from "../../amplify/functions/configurations-shared/store.ts";
import { useClients as useVault } from "../../amplify/functions/home-vault-shared/store.ts";
import { handler, placesOf } from "../../amplify/functions/capture/handler.ts";
import * as desk from "../../amplify/functions/configurations-shared/capture.ts";
import { applySpatial, readSpatial } from "../../amplify/functions/spatial-shared/spatial.ts";
import { applyDevices, readDevices } from "../../amplify/functions/device-shared/device.ts";

process.env.CAPTURE_LINKS_TABLE_NAME = "CaptureLinks";
process.env.HOME_CONFIG_VERSIONS_TABLE_NAME = "HomeConfigVersions";
process.env.HOME_CONFIG_OPTIONS_TABLE_NAME = "HomeConfigOptions";
process.env.HOME_VAULT_TABLE_NAME = "HomeVaultItems";
process.env.STORAGE_BUCKET_NAME = "bucket";

const H = "h-examplehom", OTHER = "h-examplehon";
const I = `https://digitalhome.cloud/instance/${H}`;
const LIVE = `
@prefix dhc: <https://digitalhome.cloud/ontology#> .
@prefix rec: <https://w3id.org/rec#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
<${I}/site/site-aaaaaaaa> a dhc:DigitalHome ; rdfs:label "Our home" ; rec:hasPart <${I}/building/building-bbbbbbbb> .
<${I}/building/building-bbbbbbbb> a dhc:DetachedHouse ; rdfs:label "House" ; rec:isPartOf <${I}/site/site-aaaaaaaa> ; rec:hasPart <${I}/level/level-eg000000> .
<${I}/level/level-eg000000> a rec:Level ; rdfs:label "Ground floor" ; rec:isPartOf <${I}/building/building-bbbbbbbb> ; rec:hasPart <${I}/room/room-kitchen0> .
<${I}/room/room-kitchen0> a dhc:Kitchen ; rdfs:label "Kitchen" ; rec:isPartOf <${I}/level/level-eg000000> .
`;
const LEVEL = `${I}/level/level-eg000000`, KITCHEN = `${I}/room/room-kitchen0`;

let f;
beforeEach(async () => {
  f = fakeAws();
  useCaptures(f.clients); useConfigs(f.clients); useVault(f.clients);
  await configs().seedFirstLive(H, LIVE, "user:a");
});
const call = async (key, body) => {
  const r = await handler({ requestContext: { http: { method: "POST" } }, headers: key ? { "x-capture-key": key } : {}, body: JSON.stringify(body), isBase64Encoded: false });
  return { status: r.statusCode, body: JSON.parse(r.body) };
};
const walk = async (home = H) => desk.change(home, "FR-00000-EXA1-01", "createLink", { label: "Ground floor" }, "user:a", "https://stage-portal.example.org/");

describe("capture links", () => {
  it("hands out the token once, keeps only its hash, and the link reaches its home only", async () => {
    const w = await walk();
    expect(w.url).toBe(`https://stage-portal.example.org/c/?k=${encodeURIComponent(w.key)}`);
    const row = [...f.table("CaptureLinks").values()][0];
    expect(row.keyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(w.key);
    expect((await captures().byKey(w.key)).homeId).toBe(H);
    expect(await captures().byKey(w.key.slice(0, -2) + "xx")).toBeNull();
    // the phone sees this home's rooms and levels, nothing of another
    const hello = await call(w.key, { op: "hello" });
    expect(hello.status).toBe(200);
    expect(hello.body.rooms.map((r) => [r.label, r.levelLabel])).toEqual([["Kitchen", "Ground floor"]]);
    expect(hello.body.levels.map((l) => l.label)).toEqual(["Ground floor"]);
    expect(hello.body.functions.length).toBeGreaterThan(40);
    expect((await call("", { op: "hello" })).status).toBe(403);
    expect((await call("no-such-key-of-any-link-at-all", { op: "hello" })).status).toBe(403);
    // another home's rooms are refused in an entry
    const other = await call(w.key, { op: "saveEntry", entry: { room: { iri: `https://digitalhome.cloud/instance/${OTHER}/room/room-kitchen0`, label: "K" }, functions: ["sockets/passive/socket"], device: { label: "S" } } });
    expect(other).toMatchObject({ status: 400, body: { error: expect.stringMatching(/not of this home/) } });
  });

  it("stops when withdrawn or expired, and reads but no longer writes once handed in", async () => {
    const w = await walk();
    const row = await captures().byKey(w.key);
    expect(linkRefusal({ ...row, expiresAt: Math.floor(Date.now() / 1000) - 1 })).toMatch(/expired/);
    expect(linkRefusal(row)).toBeNull();
    await call(w.key, { op: "saveEntry", entry: { room: { iri: KITCHEN, label: "Kitchen" }, functions: ["sockets/passive/socket"], device: { label: "Socket" } } });
    expect((await call(w.key, { op: "submit" })).status).toBe(200);
    expect((await call(w.key, { op: "hello" })).status).toBe(200);
    expect((await call(w.key, { op: "saveEntry", entry: {} })).status).toBe(409);
    await desk.change(H, undefined, "withdrawLink", { id: row.id }, "user:a", "");
    expect((await call(w.key, { op: "hello" })).body.error).toMatch(/withdrawn/);
    // a link of this home is not one of another
    await expect(desk.read(OTHER, "draft", { id: row.id })).rejects.toThrow(/No walk/);
  });
});

describe("the walk's rooms", () => {
  it("come from the newest open option (rooms designed, not yet live), else the live configuration", async () => {
    const c = configs();
    const opt = await c.createOption(H, `${H}-0001-0000`, "Spaces", "user:a");
    const sp = applySpatial(LIVE, [{ op: "add", parent: LEVEL, cls: "rec:Garage", label: "Garage" }], { homeId: H });
    const up = await c.options.stageUpload(opt.id);
    f.objects.set(up.key, sp.ttl);
    await c.saveOption(opt.id, up.key, 1, "user:a");
    const w = await walk();
    expect(w.walk.source).toBe(opt.id);
    expect((await call(w.key, { op: "hello" })).body.rooms.map((r) => r.label).sort()).toEqual(["Garage", "Kitchen"]);
    // asked for the live one, or an option that is not this home's
    expect((await desk.change(H, undefined, "createLink", { source: "live" }, "user:a", "")).walk.source).toBeUndefined();
    await expect(desk.change(H, undefined, "createLink", { source: `${OTHER}-p01` }, "user:a", "")).rejects.toThrow(/no open option/);
    // once the option is live, the walk reads the live configuration
    await c.promote(opt.id, "user:a");
    const hello = await call(w.key, { op: "hello" });
    expect(hello.body.from).toBe(`${H}-0002-0000`);
    expect(hello.body.rooms.map((r) => r.label).sort()).toEqual(["Garage", "Kitchen"]);
  });
});

describe("a home with no configuration yet", () => {
  it("offers only new rooms, on floors named on the phone", async () => {
    const EMPTY = "h-emptyhomea";
    const w = await walk(EMPTY);
    const hello = await call(w.key, { op: "hello" });
    expect(hello).toMatchObject({ status: 200, body: { rooms: [], levels: [], devices: [] } });
    const e = await call(w.key, { op: "saveEntry", entry: { room: { label: "Kitchen", cls: "dhc:Kitchen", levelName: "Ground floor" }, functions: ["sockets/passive/socket"], device: { label: "Socket" } } });
    expect(e.status).toBe(200);
  });
});

describe("a walk", () => {
  it("fills entry by entry, keeps photos in the vault, and goes to the inbox", async () => {
    const w = await walk();
    const e1 = await call(w.key, { op: "saveEntry", entry: { room: { iri: KITCHEN, label: "Kitchen" }, functions: ["actuators/passive/light"], device: { label: "Ceiling light" } } });
    expect(e1.status).toBe(200);
    const e2 = await call(w.key, { op: "saveEntry", entry: {
      room: { label: "Garage", level: LEVEL, cls: "rec:Garage" }, functions: ["network/controlled/access-point", "other/other:alarm siren"],
      device: { label: "Wi-Fi and alarm box" }, notes: "Brand on the sticker", barcode: "4012345678901", photos: ["a".repeat(64)],
    } });
    expect(e2.body.entries).toBe(2);
    // change an entry by its id; refuse what is no device type
    expect((await call(w.key, { op: "saveEntry", entry: { id: e1.body.entry.id, room: { iri: KITCHEN, label: "Kitchen" }, functions: ["actuators/passive/spot"], device: { label: "Spots" } } })).body.entries).toBe(2);
    expect((await call(w.key, { op: "saveEntry", entry: { room: { iri: KITCHEN, label: "Kitchen" }, functions: ["sockets"], device: { label: "X" } } })).body.error).toMatch(/no device type/);

    // a photo: where to PUT it, then kept once it arrived
    const file = { sha256: "a".repeat(64), size: 5, name: "label.jpg", contentType: "image/jpeg" };
    const up = await call(w.key, { op: "photo", file });
    expect(up.body).toMatchObject({ status: "new" });
    f.objects.set(`tenant/${H}/vault/originals/sha256/${"a".repeat(64)}.jpg`, "12345");
    expect((await call(w.key, { op: "photoDone", file })).body.status).toBe("ok");
    expect((await call(w.key, { op: "photo", file: { ...file, name: "x.gif" } })).body.error).toMatch(/JPEG, PNG or WebP/);

    expect((await call(w.key, { op: "submit" })).body.link.status).toBe("submitted");
    const inbox = await desk.read(H, "links", {});
    expect(inbox.walks.map((x) => [x.label, x.status, x.entries])).toEqual([["Ground floor", "submitted", 2]]);
    const d = await desk.read(H, "draft", { id: inbox.walks[0].id });
    expect(d.entries.map((e) => e.device.label)).toEqual(["Spots", "Wi-Fi and alarm box"]);
    await desk.change(H, undefined, "comment", { id: d.id, entry: d.entries[1].id, text: "The sticker reads a router of 2021." }, "user:claude", "");
    expect((await desk.read(H, "draft", { id: d.id })).entries[1].comments[0].text).toMatch(/router of 2021/);
  });

  it("becomes a baseline: the new rooms on their level, every thing a device in its room", async () => {
    const draft = {
      id: "c-aaaaaaaa", homeId: H, label: "Walk", comments: [],
      entries: [
        checkEntry({ room: { iri: KITCHEN, label: "Kitchen" }, functions: ["actuators/passive/light"], device: { label: "Ceiling light" }, photos: [] }, H),
        checkEntry({ room: { label: "Garage", level: LEVEL, cls: "rec:Garage" }, functions: ["sockets/passive/socket", "other:boiler fuse"], device: { label: "Garage socket" }, notes: "Old", photos: ["b".repeat(64)] }, H),
        checkEntry({ room: { label: "Garage", level: LEVEL }, functions: ["sockets/passive/outdoor"], device: { label: "Outdoor socket" }, photos: [] }, H),
        checkEntry({ room: { label: "Attic" }, functions: ["sensors/passive/smoke"], device: { label: "Smoke detector" }, photos: [] }, H),
      ],
    };
    // a new room without a level is refused until claude.ai names one or skips it
    expect(baselineOps(draft).problems[0]).toMatch(/Attic has no level/);
    const ops = baselineOps(draft, { skip: [draft.entries[3].id] });
    expect(ops.problems).toEqual([]);
    expect(ops.spaces).toEqual([{ op: "add", parent: LEVEL, cls: "rec:Garage", label: "Garage", ref: "room-1" }]);
    const sp = applySpatial(LIVE, ops.spaces, { homeId: H });
    expect(sp.problems).toEqual([]);
    const dev = applyDevices(sp.ttl, withRooms(ops.devices, sp.refs), { homeId: H });
    expect(dev.problems).toEqual([]);
    expect(readDevices(dev.ttl).map((d) => [d.label, d.room?.label, d.functions])).toEqual([
      ["Garage socket", "Garage", ["sockets/passive/socket", "other:boiler fuse"]],
      ["Outdoor socket", "Garage", ["sockets/passive/outdoor"]],
      ["Ceiling light", "Kitchen", ["actuators/passive/light"]],
    ]);
    expect(readDevices(dev.ttl).find((d) => d.label === "Garage socket").notes).toMatch(/Old\nPhotos: bbbbbbbbbbbb/);
    expect(placesOf(dev.ttl).rooms.map((r) => r.label).sort()).toEqual(["Garage", "Kitchen"]);
    expect(readSpatial(dev.ttl).site).toBeTruthy();
  });

  it("goes live as a version marked as the baseline", async () => {
    const c = configs();
    const opt = await c.createOption(H, `${H}-0001-0000`, "Baseline: walk", "user:a", "baseline");
    expect(opt.purpose).toBe("baseline");
    await expect(c.createOption(H, `${H}-0001-0000`, "X", "user:a", "rebuild")).rejects.toThrow(/baseline or design/);
    const sp = applySpatial(LIVE, [{ op: "add", parent: LEVEL, cls: "rec:Garage", label: "Garage" }], { homeId: H });
    const up = await c.options.stageUpload(opt.id);
    f.objects.set(up.key, sp.ttl);
    expect((await c.saveOption(opt.id, up.key, 1, "user:a")).status).toBe("ok");
    expect((await c.promote(opt.id, "user:a")).status).toBe("ok");
    expect((await c.versions(H)).find((v) => v.fromOption === opt.id)).toMatchObject({ kind: "major", purpose: "baseline" });
  });

  it("refuses entries that say too little or too much", () => {
    expect(() => checkEntry({ room: { iri: KITCHEN, label: "Kitchen" }, functions: [], device: { label: "X" } }, H)).toThrow(CaptureRefused);
    expect(() => checkEntry({ room: { iri: KITCHEN, label: "Kitchen" }, functions: ["sockets/passive/socket"], device: { label: "" } }, H)).toThrow(/name/);
    expect(() => checkEntry({ room: { iri: KITCHEN, label: "Kitchen" }, functions: ["sockets/passive/socket"], device: { label: "X" }, photos: ["nope"] }, H)).toThrow(/SHA-256/);
    expect(checkEntry({ room: { label: "Cellar", levelName: "Basement" }, functions: ["sensors/other:radon meter"], device: { label: "Meter" } }, H))
      .toMatchObject({ room: { label: "Cellar", levelName: "Basement" }, functions: ["sensors/other:radon meter"] });
  });
});

describe("a walk's step", () => {
  const start = (stage) => desk.change(H, undefined, "createLink", { stage }, "user:a", "");
  const room = { iri: KITCHEN, label: "Kitchen" };
  const socket = { room, functions: ["sockets/passive/socket"], device: { label: "Socket" } };

  it("design holds wishes only, the others never one", async () => {
    await expect(start("sell")).rejects.toThrow(/stage is observe/);
    const d = await start("design");
    expect(d.walk.stage).toBe("design");
    expect((await call(d.key, { op: "hello" })).body.link.stage).toBe("design");
    expect((await call(d.key, { op: "saveEntry", entry: socket })).body.error).toMatch(/holds wishes/);
    const wish = { kind: "wish", want: "add", room, notes: "An island with two sockets" };
    const got = await call(d.key, { op: "saveEntry", entry: wish });
    expect(got.body.entry).toMatchObject({ kind: "wish", want: "add", functions: [], device: { label: "" } });
    expect((await call(d.key, { op: "saveEntry", entry: { ...wish, id: got.body.entry.id, want: "remove", functions: ["sockets/passive/socket"], notes: "" } })).body.entries).toBe(1);
    expect((await call(d.key, { op: "saveEntry", entry: { ...wish, notes: " " } })).body.error).toMatch(/what you would like/);
    expect((await call(d.key, { op: "saveEntry", entry: { ...wish, want: "buy" } })).body.error).toMatch(/add, change, move or remove/);
    for (const s of ["observe", "build", "run", undefined]) {
      expect((await call((await start(s)).key, { op: "saveEntry", entry: wish })).body.error).toMatch(/design walk/);
    }
  });

  it("observe takes a room's measurements in metres", async () => {
    const w = await start("observe");
    const save = async (measures) => (await call(w.key, { op: "saveEntry", entry: { kind: "measure", room, measures, device: { label: "x" }, functions: ["nope"] } })).body;
    expect((await save({ length: "4.256", width: 3, height: "" })).entry).toMatchObject({ kind: "measure", measures: { length: 4.256, width: 3 }, functions: [], device: { label: "" } });
    expect((await save({})).error).toMatch(/at least one/);
    for (const bad of [0, -2, 365, "3,65", "wide"]) expect((await save({ length: bad })).error).toMatch(/in metres/);
    expect((await call(w.key, { op: "saveEntry", entry: socket })).status).toBe(200);
    expect((await call(w.key, { op: "saveEntry", entry: { ...socket, kind: "guess" } })).status).toBe(400);
  });

  it("records a space itself: pictures, a size, a note, or several of them", async () => {
    const w = await start("observe");
    const save = async (e) => (await call(w.key, { op: "saveEntry", entry: { kind: "space", room, device: { label: "x" }, functions: ["nope"], ...e } })).body;
    const sha = "a".repeat(64), film = "b".repeat(64);
    expect((await save({ photos: [sha], videos: [film, film] })).entry).toMatchObject({ kind: "space", photos: [sha], videos: [film], functions: [], device: { label: "" } });
    expect((await save({ notes: "Damp in the corner" })).entry.measures).toBeUndefined();
    expect((await save({ measures: { height: 2.1 } })).entry.measures).toEqual({ height: 2.1 });
    expect((await save({})).error).toMatch(/photo or a video/);
    expect((await save({ videos: ["1", "2", "3", "4"] })).error).toMatch(/At most 3 videos/);
    const offer = (name, mb, contentType) => call(w.key, { op: "photo", file: { sha256: film, size: mb * 1024 * 1024, name, contentType, thumb: true } });
    const ok = await offer("walk.mp4", 150, "video/mp4");
    expect(ok.body).toMatchObject({ status: "new", kind: "video", headers: { "Content-Type": "video/mp4" }, thumbHeaders: { "Content-Type": "image/webp" } });
    expect((await call(w.key, { op: "photo", file: { sha256: sha, size: 9, name: "a.jpg", thumbType: "image/jpeg" } })).body.thumbHeaders).toEqual({ "Content-Type": "image/jpeg" });
    expect((await offer("walk.mov", 250)).body.error).toMatch(/at most 200 MB/);
    expect((await offer("walk.avi", 5)).body.error).toMatch(/MP4, MOV or WebM/);
    const ops = baselineOps({ id: "c-aaaaaaaa", homeId: H, label: "W", comments: [], entries: [checkEntry({ kind: "space", room: { label: "Cellar", level: LEVEL }, photos: [sha], videos: [film] }, H)] });
    expect(ops.devices).toEqual([]);
    expect(ops.seen).toEqual([{ room: "$room-1", label: "Cellar", photos: [sha], videos: [film] }]);
  });

  it("a baseline makes a measured new room, hands the sizes on, and never makes a wish a device", () => {
    const d = { id: "c-aaaaaaaa", homeId: H, label: "W", comments: [], entries: [
      checkEntry({ kind: "measure", room: { label: "Cellar", level: LEVEL }, measures: { length: 5, width: 4 }, notes: "L-shaped" }, H),
      checkEntry({ kind: "measure", room, measures: { height: 2.5 } }, H),
      checkEntry({ kind: "wish", want: "add", room, functions: ["sockets/passive/socket"], device: { label: "New socket" } }, H, undefined, "design"),
    ] };
    const ops = baselineOps(d);
    expect(ops.devices).toEqual([]);
    expect(ops.spaces.map((s) => s.label)).toEqual(["Cellar"]);
    expect(withRooms(ops.seen, { "room-1": "made" })).toEqual([
      { room: "made", label: "Cellar", measures: { length: 5, width: 4 }, notes: "L-shaped" }, { room: KITCHEN, label: "Kitchen", measures: { height: 2.5 } },
    ]);
  });
});
