// Organisations (darkfactory ADR 0021, amended 2026-12-08): the rec:Organization
// owning homes is the inventory's tenant; a home's owners keep that home only.
import { beforeEach, describe, expect, it } from "vitest";
import {
  ORG_ID, PLATFORM, administersOrg, createOrg, keepsHome, mintOrgId, orgOfHome, orgTurtle, personalOrg,
  readsOrg, removeMember, rightsOf, setMember, useDoc,
} from "../../amplify/functions/organisations-shared/orgs.ts";

process.env.ORGANIZATIONS_TABLE_NAME = "Organizations";
process.env.ORG_MEMBERS_TABLE_NAME = "OrgMembers";
process.env.DIGITALHOME_TABLE_NAME = "DigitalHome";

const failed = () => Object.assign(new Error("condition"), { name: "ConditionalCheckFailedException" });

// Three tables in memory, answering the few shapes orgs.ts sends.
function fakeDoc(homes) {
  const orgs = new Map();
  const members = new Map();          // `${sub}|${orgId}`
  const home = new Map(homes.map((h) => [h.smartHomeId, { ...h }]));
  const calls = [];
  return {
    orgs, members, home, calls,
    async send(cmd) {
      const name = cmd.constructor.name, i = cmd.input;
      calls.push(name);
      const v = i.ExpressionAttributeValues || {};
      if (i.TableName === "Organizations") {
        if (name === "GetCommand") return { Item: orgs.get(i.Key.orgId) };
        if (name === "PutCommand") {
          if (i.ConditionExpression === "attribute_not_exists(orgId)" && orgs.has(i.Item.orgId)) throw failed();
          if (i.ConditionExpression === "attribute_exists(orgId)" && !orgs.has(i.Item.orgId)) throw failed();
          orgs.set(i.Item.orgId, { ...i.Item }); return {};
        }
        if (name === "DeleteCommand") { orgs.delete(i.Key.orgId); return {}; }
      }
      if (i.TableName === "OrgMembers") {
        const key = (x) => `${x.sub}|${x.orgId}`;
        if (name === "GetCommand") return { Item: members.get(key(i.Key)) };
        if (name === "PutCommand") {
          if (i.ConditionExpression && members.has(key(i.Item))) throw failed();
          members.set(key(i.Item), { ...i.Item }); return {};
        }
        if (name === "DeleteCommand") { members.delete(key(i.Key)); return {}; }
        if (name === "QueryCommand") {
          const rows = [...members.values()];
          return { Items: i.IndexName === "byOrg" ? rows.filter((m) => m.orgId === v[":o"]) : rows.filter((m) => m.sub === v[":s"]) };
        }
      }
      if (i.TableName === "DigitalHome") {
        if (name === "ScanCommand") {
          const rows = [...home.values()];
          return { Items: v[":sub"] !== undefined ? rows.filter((h) => (h.owners || []).includes(v[":sub"])) : rows.filter((h) => h.organizationId === v[":o"]) };
        }
        if (name === "GetCommand") return { Item: home.get(i.Key.smartHomeId) };
        if (name === "UpdateCommand") {
          const h = home.get(i.Key.smartHomeId);
          if (!h) throw failed();
          if (i.ConditionExpression.includes("attribute_not_exists(organizationId)") && h.organizationId) throw failed();
          if (i.ConditionExpression === "organizationId = :was" && h.organizationId !== v[":was"]) throw failed();
          h.organizationId = v[":o"]; return {};
        }
      }
      throw new Error(`fake doc: ${name} on ${i.TableName}`);
    },
  };
}

const HOME_A = { smartHomeId: "FR-1-A", homeId: "h-aaaaaaaaaa", owners: ["sub-ann"], createdBy: "sub-ann", isDemo: false };
const HOME_B = { smartHomeId: "FR-1-B", homeId: "h-bbbbbbbbbb", owners: ["sub-ann", "sub-bob"], createdBy: "sub-ann", isDemo: false };
const DEMO = { smartHomeId: "DE-DEMO", homeId: "h-dddddddddd", owners: [], createdBy: "sub-x", isDemo: true };
let db;
beforeEach(() => { db = fakeDoc([HOME_A, HOME_B, DEMO]); useDoc(db); });

describe("organisations: an id, REC, and a home's organisation", () => {
  it("is o- and ten readable characters", () => {
    const seen = new Set(Array.from({ length: 2000 }, mintOrgId));
    expect(seen.size).toBe(2000);
    for (const id of seen) expect(id).toMatch(ORG_ID);
  });

  it("a home without one goes to its creator's personal organisation, once; demo homes to the platform's", async () => {
    const a = await orgOfHome({ ...HOME_A });
    const b = await orgOfHome({ ...HOME_B });
    expect(a).toMatch(ORG_ID);
    expect(b).toBe(a);
    expect(db.home.get("FR-1-A").organizationId).toBe(a);
    expect(db.orgs.get(a).personalOf).toBe("sub-ann");
    expect(db.members.get(`sub-ann|${a}`).role).toBe("admin");
    const d = await orgOfHome({ ...DEMO });
    expect(d).not.toBe(a);
    expect(db.orgs.get(d).personalOf).toBe(PLATFORM);
    expect([...db.members.values()].some((m) => m.sub === PLATFORM && m.role)).toBe(false);
  });

  it("two functions racing make one personal organisation", async () => {
    const [x, y] = await Promise.all([personalOrg("sub-cy"), personalOrg("sub-cy")]);
    expect(x).toBe(y);
    expect([...db.orgs.values()].filter((o) => o.personalOf === "sub-cy")).toHaveLength(1);
  });

  it("is written in REC, without addresses or e-mails", () => {
    const ttl = orgTurtle({ orgId: "o-abcdefghjk", name: 'Ann "the" home', recClass: "rec:Organization" },
      [{ homeId: "h-aaaaaaaaaa" }], [{ sub: "sub-ann", role: "admin" }]);
    expect(ttl).toContain("<https://digitalhome.cloud/id/o-abcdefghjk> a rec:Organization");
    expect(ttl).toContain('rdfs:label "Ann \\"the\\" home"');
    expect(ttl).toContain("rec:owns <https://digitalhome.cloud/id/h-aaaaaaaaaa>");
    expect(ttl).toContain("rec:hasMember <https://digitalhome.cloud/id/person/sub-ann>");
    expect(ttl).not.toMatch(/FR-1-A|\w@\w/);
  });
});

describe("organisations: who may do what", () => {
  it("the creator administers; a co-owner keeps the home they own and only reads the catalogue", async () => {
    const org = await orgOfHome({ ...HOME_A });
    await orgOfHome({ ...HOME_B });
    const ann = await rightsOf({ sub: "sub-ann" });
    const bob = await rightsOf({ sub: "sub-bob" });
    expect(administersOrg(ann, org)).toBe(true);
    expect(readsOrg(bob, org)).toBe(true);
    expect(administersOrg(bob, org)).toBe(false);
    expect(keepsHome(bob, db.home.get("FR-1-B"))).toBe(true);
    expect(keepsHome(bob, db.home.get("FR-1-A"))).toBe(false);
    expect(keepsHome(ann, db.home.get("FR-1-A"))).toBe(true);
    const stranger = await rightsOf({ sub: "sub-zed" });
    expect(readsOrg(stranger, org)).toBe(false);
    const admin = await rightsOf({ sub: "sub-zed", groups: ["dhc-admins"] });
    expect(administersOrg(admin, org)).toBe(true);
  });

  it("an organisation keeps at least one admin", async () => {
    const org = (await createOrg({ sub: "sub-ann" }, "Lab", "rec:Company")).orgId;
    await setMember(org, "sub-bob", "member", "sub-ann");
    await expect(removeMember(org, "sub-ann")).rejects.toThrow(/at least one admin/);
    await expect(setMember(org, "sub-ann", "member", "sub-ann")).rejects.toThrow(/at least one admin/);
    await setMember(org, "sub-bob", "admin", "sub-ann");
    await removeMember(org, "sub-ann");
    expect(db.members.has(`sub-ann|${org}`)).toBe(false);
    await expect(createOrg({ sub: "sub-ann" }, "  ", undefined)).rejects.toThrow(/needs a name/);
    await expect(createOrg({ sub: "sub-ann" }, "X", "rec:Room")).rejects.toThrow(/No organisation class/);
  });
});
