// inventory (AppSync): `inventory(op, args)` reads, `changeInventory(op, args)`
// writes (darkfactory ADR 0021, amended 2026-12-08). One query and one
// mutation with an operation name, as Maker-5's materials function; the
// operations are @dlab5/inventory's store.
//
// The tenant is the organisation (o-…, a rec:Organization) that owns the
// homes: its catalogue — the articles — is one for all of them. Each home
// (h-…) is a space of it: a unit (a device) and a place (a room of the twin,
// a cabinet in it) are in one home.
//
// Who may do what (the store asks the Actor, profile.ts the spaces):
//   the organisation's admins, dhc-admins     everything, in every home
//   a home's owners                           the units, places and labels of
//                                             that home; the catalogue, read
//   anyone else                               nothing
//
// Args carry the homeId (a home's units and places; its organisation is the
// tenant) or the orgId (the catalogue alone).

import type { AppSyncIdentityCognito, AppSyncResolverEvent } from "aws-lambda";
import { clientKindOf } from "../mcp-shared/clientName";
import "./profile";
import * as st from "@dlab5/inventory/store";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { CATEGORY_LIST } from "./categories.generated";
import * as links from "./links";
import { homeFor } from "../configurations-shared/access";
import {
  OrgRefused, administersOrg, keepsHome, mustOrg, orgOfHome, readsOrg, rightsOf, type Home, type Rights,
} from "../organisations-shared/orgs";

type Args = { op?: string; args?: string | Record<string, unknown> };

const actorFor = (by: string, r: Rights, tenant: string): st.Actor => ({
  by,
  tenants: r.dhcAdmin ? new Set([...r.orgs, tenant]) : r.orgs,
  admin: (t) => administersOrg(r, t),
  usesSpace: () => false,   // no workspaces reserve parts in a home
  seesSpace: (s) => r.homes.has(s),
  worksSpace: (s) => r.homes.has(s),
});

const READS = new Set(["articles", "article", "unit", "resolve", "boxes", "box", "categories", "units", "rooms"]);
/** What claude.ai's token may do here (darkfactory ADR 0022): the reads and the moves of a device; no catalogue, labels or deletions. */
export const CHAT_OPS = new Set([...READS, "receive", "checkIn", "checkOut", "linkUnit"]);

/** A room of the twin, as the Portal read it from the home's live configuration. */
interface TwinRoom { iri: string; label: string }




export const handler = async (event: AppSyncResolverEvent<Args>) => {
  // the scheduled run (EventBridge, every 15 minutes): every linked organisation
  if ((event as unknown as { source?: string }).source === "aws.events") return links.syncAll();
  const identity = event.identity as AppSyncIdentityCognito | undefined;
  if (!identity?.sub) throw new Error("Unauthenticated");
  const field = (event as unknown as { fieldName?: string }).fieldName ?? event.info?.fieldName;
  const op = String(event.arguments?.op ?? "");
  const raw = event.arguments?.args;
  const a = (typeof raw === "string" ? JSON.parse(raw || "{}") : raw ?? {}) as Record<string, any>;
  if (field === "inventory" && !READS.has(op)) throw new Error(`inventory: ${op} is a change`);
  const kind = await clientKindOf(event.identity);
  if (kind === "unknown") throw new Error("Which app this comes from could not be told just now. Try again in a moment.");
  if (kind === "chat" && !CHAT_OPS.has(op)) throw new Error(`${op} is not done from a chat. Do it on the site.`);
  const by = `user:${identity.username}`;
  const who = { sub: identity.sub, username: identity.username, groups: identity.groups || [] };
  try {
    const r = await rightsOf(who);
    // a scanned code names its organisation: the person's own are searched
    if (op === "resolve") return JSON.stringify(await st.resolve(actorFor(by, r, ""), String(a.code ?? "")));

    // the tenant: the home's organisation, or the organisation named
    let home: Home | undefined;
    let t: string;
    if (a.homeId) {
      home = await homeFor(a.homeId) as Home;
      t = await orgOfHome(home);
      if (!keepsHome(r, home)) throw new OrgRefused("Not authorized");
    } else {
      t = (await mustOrg(a.orgId)).orgId;
      if (!readsOrg(r, t)) throw new OrgRefused("No such organisation.");
    }
    const h = home?.homeId;
    const needHome = () => { if (!h) throw new OrgRefused("Name the home."); return h; };
    const actor = actorFor(by, r, t);

    const out = await (async () => {
      switch (op) {
        // the link to Maker-5 (ADR 0023)
        case "linkStatus": case "linkStart": case "linkPoll": case "unlink": case "syncNow": {
          if (!administersOrg(r, t)) throw new OrgRefused("Only the organisation's admins link it to Maker-5.");
          if (op === "linkStatus") return links.linkStatus(t);
          if (op === "linkStart") return links.startLink(t, by);
          if (op === "linkPoll") return links.pollLink(t, by);
          if (op === "unlink") return links.unlink(t);
          return links.syncOrg(t);
        }

        // the catalogue
        case "articles": return st.listArticles(actor, t, a.q ?? "", a.category ?? "");
        case "article": return st.article(actor, t, String(a.id));
        case "categories": return st.categories(actor, t);
        case "saveArticle": return st.saveArticle(actor, t, { ...(a.article ?? {}), tracking: "serial", family: "dhc" });
        case "deleteArticle": return st.deleteArticle(actor, t, String(a.id));
        case "articleRef": return st.articleRef(actor, t, String(a.articleId), String(a.ref ?? ""));

        // a home's devices
        case "units": return st.spaceUnits(actor, t, needHome());
        case "unit": return st.unit(actor, t, String(a.id));
        case "receive": return st.receive(actor, t, String(a.articleId), { ...a, spaceId: needHome() });
        case "changeUnit": return st.changeUnit(actor, t, String(a.unitId), a);
        case "deleteUnit": return st.deleteUnit(actor, t, String(a.unitId), a.note);
        case "linkUnit": return st.linkUnit(actor, t, String(a.from), a.rel, String(a.to), a.note === undefined ? undefined : String(a.note));
        case "unlinkUnit": return st.unlinkUnit(actor, t, String(a.from), a.rel, String(a.to));

        // labels
        case "mintCodes": return st.mintCodes(actor, t, Number(a.n), "dhc", needHome());
        case "bindCode": return st.bindCode(actor, t, String(a.code), String(a.kind), String(a.id));
        case "unbindCode": return st.unbindCode(actor, t, String(a.code));

        // places: the home's rooms, and cabinets, shelves and boxes in them
        // a home's places, or the organisation's (as far as the caller sees: an owner, their homes')
        case "boxes": return st.listBoxes(actor, t, String(a.q ?? ""), h ?? "");
        case "box": return st.box(actor, t, String(a.id));
        case "rooms": return (await st.listBoxes(actor, t, "", needHome())).filter((b) => b.kind === "room");
        case "syncRooms": return syncRooms(actor, t, needHome(), a.rooms);
        case "labelRooms": return labelRooms(actor, t, needHome());
        case "saveBox": {
          const b = a.box ?? {};
          if (b.kind === "room") throw new OrgRefused("A room comes from the twin: sync the rooms.");
          return st.saveBox(actor, t, { ...b, ...(b.id || b.parentId ? {} : { spaceId: needHome() }) });
        }
        case "makeBoxes": return st.makeBoxes(actor, t, { ...a, spaceId: needHome() });
        case "moveBox": return st.moveBox(actor, t, String(a.id), a);
        case "deleteBox": return st.deleteBox(actor, t, String(a.id));
        case "checkIn": return st.checkIn(actor, t, String(a.boxId), { unitId: a.unitId, note: a.note });
        case "checkOut": return st.checkOut(actor, t, String(a.boxId), { unitId: a.unitId, note: a.note });

        // the old device list (DeviceInstance), brought over once
        case "importDevices": return importDevices(actor, t, home!, a.dryRun !== false);

        // pictures of a unit (an article's: the admins')
        case "pictureUpload": return st.pictureUpload(actor, t, String(a.ownerId), a);
        case "pictureDone": return st.pictureDone(actor, t, String(a.ownerId), String(a.pictureId), String(a.type ?? ""));
        case "pictureRemove": return st.pictureRemove(actor, t, String(a.ownerId), String(a.pictureId));
        default: throw new st.Refused(`No operation ${op}.`);
      }
    })();
    return JSON.stringify(out ?? null);
  } catch (e) {
    if (e instanceof st.Refused || e instanceof st.BadCode || e instanceof OrgRefused) throw new Error(e.message);
    throw e;
  }
};

/**
 * The home's rooms and areas, as places: one place of kind "room" per space
 * of the live configuration, named as there. A place whose space left the
 * configuration is kept (it may hold things) and reported, never deleted.
 */
async function syncRooms(actor: st.Actor, t: string, homeId: string, list: unknown) {
  if (!Array.isArray(list) || list.length > 300) throw new OrgRefused("Send the rooms of the live configuration, at most 300.");
  const rooms: TwinRoom[] = list.map((x: any) => ({ iri: String(x?.iri ?? "").trim(), label: String(x?.label ?? "").trim().slice(0, 120) }))
    .filter((x) => /^https:\/\//.test(x.iri));
  const had = (await st.listBoxes(actor, t, "", homeId)).filter((b) => b.kind === "room");
  const byIri = new Map(had.map((b) => [b.spaceIri, b]));
  const created: string[] = [];
  const renamed: string[] = [];
  for (const room of rooms) {
    const name = room.label || room.iri.replace(/^.*[/#]/, "");
    const b = byIri.get(room.iri);
    if (!b) {
      created.push((await st.saveBox(actor, t, { name, kind: "room", spaceIri: room.iri, spaceId: homeId })).id);
    } else if (b.name !== name) {
      await st.saveBox(actor, t, { id: b.id, name });
      renamed.push(b.id);
    }
  }
  const live = new Set(rooms.map((x) => x.iri));
  return { created, renamed, gone: had.filter((b) => !live.has(b.spaceIri ?? "")).map((b) => ({ id: b.id, name: b.name })) };
}

/** A label for every room that has none yet: minted, bound, ready to print. */
async function labelRooms(actor: st.Actor, t: string, homeId: string) {
  const rooms = (await st.listBoxes(actor, t, "", homeId)).filter((b) => b.kind === "room");
  const out: Array<{ id: string; name: string; code: string }> = [];
  for (const room of rooms) {
    const codes = (await st.box(actor, t, room.id)).codes as Array<{ kind: string; value: string }>;
    const own = codes.find((c) => c.kind === "m5");
    if (own) { out.push({ id: room.id, name: room.name, code: own.value }); continue; }
    const [{ code }] = await st.mintCodes(actor, t, 1, "dhc", homeId);
    await st.bindCode(actor, t, code, "box", room.id);
    out.push({ id: room.id, name: room.name, code });
  }
  return out;
}

/* ------------------------------------------------ the old device list ---- */

interface DeviceRow {
  id: string; smartHomeId: string; modelNumber: string; article?: string; serialNumber: string; deviceType: string;
  purchaseDate?: string; installationDate?: string; firmwareVersion?: string; lifecycleState?: string; location?: string;
}

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));

/** The inventory category whose label (in any language) is the old device type; "other" when none is. */
export function categoryOfDeviceType(deviceType: string): string {
  const want = deviceType.trim().toLowerCase();
  const hit = CATEGORY_LIST.find((c) => c.top !== null && Object.values(c.label as Record<string, string>).some((l) => l.toLowerCase() === want))
    ?? CATEGORY_LIST.find((c) => Object.values(c.label as Record<string, string>).some((l) => l.toLowerCase() === want));
  return hit?.code ?? "other";
}

/**
 * A home's DeviceInstance rows, into the organisation's inventory (ADR 0021:
 * "DeviceInstance moved into the inventory once"): one article per
 * marketplace article (kept as its sameAs) or model number, one unit per
 * device, in the room whose name its free-text location is, else with the
 * location as text. A device whose serial is already a unit of that article
 * is skipped, so running it twice brings nothing twice. A dry run (the
 * default) only says what it would do. An organisation admin's: it adds to
 * the catalogue.
 */
async function importDevices(actor: st.Actor, t: string, home: Home, dryRun: boolean) {
  if (!actor.admin(t)) throw new OrgRefused("An admin of the organisation brings the old device list over: it adds to the catalogue.");
  const rows: DeviceRow[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const r = await doc.send(new QueryCommand({
      TableName: process.env.DEVICEINSTANCE_TABLE_NAME!, IndexName: "deviceInstancesBySmartHomeId",
      KeyConditionExpression: "smartHomeId = :s", ExpressionAttributeValues: { ":s": home.smartHomeId }, ExclusiveStartKey: start,
    }));
    rows.push(...((r.Items ?? []) as DeviceRow[]));
    start = r.LastEvaluatedKey;
  } while (start);
  const homeId = home.homeId!;
  const [articles, units, rooms] = await Promise.all([
    st.listArticles(actor, t), st.spaceUnits(actor, t, homeId),
    st.listBoxes(actor, t, "", homeId).then((b) => b.filter((x) => x.kind === "room")),
  ]);
  const made = new Map<string, string>();   // article key → id, for articles made in this run
  const keyOf = (d: DeviceRow) => d.article ? `iri:${d.article}` : `mpn:${d.modelNumber.trim().toLowerCase()}`;
  const articleFor = (d: DeviceRow) => made.get(keyOf(d)) ?? articles.find((x) =>
    d.article ? (x as { sameAs?: string }).sameAs === d.article : !(x as { sameAs?: string }).sameAs && (x.mpn ?? "").toLowerCase() === d.modelNumber.trim().toLowerCase())?.id;
  const plan: Array<Record<string, unknown>> = [];
  for (const d of rows.sort((x, y) => x.id.localeCompare(y.id))) {
    const serial = String(d.serialNumber ?? "").trim();
    let articleId = articleFor(d);
    if (articleId && serial && units.some((u) => u.articleId === articleId && (u.serial ?? "").toLowerCase() === serial.toLowerCase())) {
      plan.push({ device: d.id, serial, action: "skip", why: "already a unit" });
      continue;
    }
    const room = d.location ? rooms.find((r) => r.name.trim().toLowerCase() === d.location!.trim().toLowerCase()) : undefined;
    const category = categoryOfDeviceType(d.deviceType ?? "");
    const step = { device: d.id, serial, model: d.modelNumber, sameAs: d.article, category, room: room?.name,
      location: room ? undefined : d.location, article: articleId ?? "new", action: "import" };
    plan.push(step);
    if (dryRun) { if (!articleId) made.set(keyOf(d), "new"); continue; }
    if (!articleId) {
      const name = d.article ? decodeURIComponent(d.article.replace(/^.*\//, "")) : d.modelNumber;
      articleId = (await st.saveArticle(actor, t, {
        name, category, mpn: d.modelNumber, tracking: "serial", family: "dhc", ...(d.article ? { sameAs: d.article } : {}),
      })).id;
      made.set(keyOf(d), articleId);
      step.article = articleId;
    }
    const note = [d.purchaseDate && `bought ${d.purchaseDate}`, d.installationDate && `installed ${d.installationDate}`,
      d.lifecycleState && d.lifecycleState !== "ACTIVE" && d.lifecycleState.toLowerCase(), `from DeviceInstance ${d.id}`].filter(Boolean).join("; ");
    const got = await st.receive(actor, t, articleId, {
      units: [{ serial: serial || undefined, location: room ? undefined : d.location }], note, spaceId: homeId, boxId: room?.id,
    });
    const unitId = got.units[0]?.id;
    if (unitId && d.firmwareVersion) {
      await st.changeUnit(actor, t, unitId, { firmware: { name: d.modelNumber, version: d.firmwareVersion } });
    }
    Object.assign(step, { unit: unitId });
  }
  return { dryRun, devices: rows.length, plan };
}
