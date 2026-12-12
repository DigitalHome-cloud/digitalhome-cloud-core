// organisations (AppSync): `organisations(op, args)` reads, `changeOrganisations(op,
// args)` writes (darkfactory ADR 0021, amended 2026-12-08). An organisation is a
// rec:Organization: it owns homes (rec:owns) and has members (rec:hasMember);
// its admins keep its catalogue and all its homes.
//
//   reads    mine                 the person's organisations, each with the homes they see
//            org {orgId}          one, with its members (admins) and homes
//            graph {orgId}        the same in REC, as Turtle
//   writes   create {name, recClass}
//            update {orgId, name?, recClass?}            an admin's
//            addMember {orgId, email, role?}             an admin's
//            setRole {orgId, sub, role}                  an admin's
//            removeMember {orgId, sub}                   an admin's, or the member leaving
//            moveHome {homeId, orgId}                    an admin of the new one, and an
//                                                        admin of the old one or the home's owner;
//                                                        only while the home's inventory is empty

import type { AppSyncIdentityCognito, AppSyncResolverEvent } from "aws-lambda";
import { clientKindOf } from "../mcp-shared/clientName";
import { CognitoIdentityProviderClient, ListUsersCommand } from "@aws-sdk/client-cognito-identity-provider";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { homeFor } from "../configurations-shared/access";
import {
  OrgRefused, administersOrg, createOrg, homesOfOrg, keepsHome, membersOf, mustOrg, orgOfHome, orgTurtle,
  readsOrg, removeMember, rightsOf, setHomeOrg, setMember, updateOrg, type Home, type Rights, type Role,
} from "../organisations-shared/orgs";

type Args = { op?: string; args?: string | Record<string, unknown> };
const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const cognito = new CognitoIdentityProviderClient({});

const READS = new Set(["mine", "org", "graph"]);

const homeView = (h: Home, r: Rights) => ({
  homeId: h.homeId, smartHomeId: h.smartHomeId, city: h.city, isDemo: h.isDemo, owned: r.homes.has(h.homeId!),
});

/** The homes of an organisation this person sees: all of them for its admins, else the ones they own. */
async function homesSeen(orgId: string, r: Rights) {
  const all = await homesOfOrg(orgId);
  return all.filter((h) => administersOrg(r, orgId) || r.homes.has(h.homeId!)).map((h) => homeView(h, r));
}

async function subByEmail(email: string): Promise<string> {
  const e = email.trim().toLowerCase();
  if (!/^[^\s@"]+@[^\s@"]+\.[^\s@"]+$/.test(e)) throw new OrgRefused("That is not an e-mail address.");
  const r = await cognito.send(new ListUsersCommand({
    UserPoolId: process.env.USER_POOL_ID!, Filter: `email = "${e}"`, Limit: 2,
  }));
  const sub = r.Users?.[0]?.Attributes?.find((a) => a.Name === "sub")?.Value;
  if (!sub || (r.Users?.length ?? 0) > 1) throw new OrgRefused("Nobody has signed up with that e-mail address yet.");
  return sub;
}

/** Is anything of this home in the inventory? A home with units or places stays with its organisation. */
async function inventoryOf(homeId: string): Promise<boolean> {
  for (const TableName of [process.env.UNITS_TABLE_NAME!, process.env.BOXES_TABLE_NAME!]) {
    const r = await doc.send(new QueryCommand({
      TableName, IndexName: "bySpace", KeyConditionExpression: "spaceId = :s", ExpressionAttributeValues: { ":s": homeId }, Limit: 1,
    }));
    if (r.Items?.length) return true;
  }
  return false;
}

export const handler = async (event: AppSyncResolverEvent<Args>) => {
  const identity = event.identity as AppSyncIdentityCognito | undefined;
  if (!identity?.sub) throw new Error("Unauthenticated");
  const field = (event as unknown as { fieldName?: string }).fieldName ?? event.info?.fieldName;
  const op = String(event.arguments?.op ?? "");
  const raw = event.arguments?.args;
  const a = (typeof raw === "string" ? JSON.parse(raw || "{}") : raw ?? {}) as Record<string, any>;
  if (field === "organisations" && !READS.has(op)) throw new Error(`organisations: ${op} is a change`);
  // claude.ai's token (darkfactory ADR 0022) reads who is in which organisation, and changes nothing
  const kind = await clientKindOf(event.identity);
  if (kind === "unknown") throw new Error("Which app this comes from could not be told just now. Try again in a moment.");
  if (kind === "chat" && !(op === "mine" || op === "org")) throw new Error(`${op} is not done from a chat. Do it on the site.`);
  const who = { sub: identity.sub, username: identity.username, groups: identity.groups || [] };
  const by = identity.sub;
  try {
    const r = await rightsOf(who);
    const admin = (orgId: string) => { if (!administersOrg(r, orgId)) throw new OrgRefused("Only the organisation's admins do that."); };
    const out = await (async () => {
      switch (op) {
        case "mine": {
          const ids = [...r.orgs];
          const orgs = await Promise.all(ids.map(async (id) => {
            const o = await mustOrg(id);
            return { ...o, role: r.admins.has(id) ? "admin" : (await membersOf(id)).some((m) => m.sub === by) ? "member" : "owner",
              homes: await homesSeen(id, r) };
          }));
          return orgs.sort((x, y) => Number(Boolean(y.personalOf)) - Number(Boolean(x.personalOf)) || x.name.localeCompare(y.name));
        }
        case "org": {
          const o = await mustOrg(a.orgId);
          if (!readsOrg(r, o.orgId)) throw new OrgRefused("No such organisation.");
          return {
            ...o, admin: administersOrg(r, o.orgId), homes: await homesSeen(o.orgId, r),
            members: administersOrg(r, o.orgId) ? await membersOf(o.orgId) : [],
          };
        }
        case "graph": {
          const o = await mustOrg(a.orgId);
          admin(o.orgId);
          return { turtle: orgTurtle(o, await homesOfOrg(o.orgId), await membersOf(o.orgId)) };
        }
        case "create": return createOrg(who, a.name, a.recClass);
        case "update": admin(String(a.orgId)); return updateOrg(String(a.orgId), a);
        case "addMember": {
          admin(String(a.orgId));
          const sub = await subByEmail(String(a.email ?? ""));
          return setMember(String(a.orgId), sub, (a.role ?? "member") as Role, by, String(a.email).trim().toLowerCase());
        }
        case "setRole": {
          admin(String(a.orgId));
          const m = (await membersOf(String(a.orgId))).find((x) => x.sub === String(a.sub));
          if (!m) throw new OrgRefused("Not a member.");
          return setMember(m.orgId, m.sub, a.role as Role, by, m.email);
        }
        case "removeMember":
          if (String(a.sub) !== by) admin(String(a.orgId));
          await removeMember(String(a.orgId), String(a.sub));
          return { removed: a.sub };
        case "moveHome": {
          const home = await homeFor(a.homeId) as Home;
          const from = await orgOfHome(home);
          const to = (await mustOrg(a.orgId)).orgId;
          if (to === from) return { homeId: home.homeId, orgId: to };
          admin(to);
          if (!(administersOrg(r, from) || r.homes.has(home.homeId!))) throw new OrgRefused("Only an admin of its organisation or its owner moves a home.");
          if (!keepsHome(r, home)) throw new OrgRefused("Only an admin of its organisation or its owner moves a home.");
          if (await inventoryOf(home.homeId!)) {
            throw new OrgRefused("The home has devices or places in its organisation's inventory: they stay with that organisation, so the home cannot move yet.");
          }
          await setHomeOrg(home, to);
          return { homeId: home.homeId, orgId: to };
        }
        default: throw new OrgRefused(`No operation ${op}.`);
      }
    })();
    return JSON.stringify(out ?? null);
  } catch (e) {
    if (e instanceof OrgRefused) throw new Error(e.message);
    throw e;
  }
};
