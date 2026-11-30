// inventory (AppSync): `inventory(op, args)` reads, `changeInventory(op, args)`
// writes, for a home (darkfactory ADR 0021). One query and one mutation with
// an operation name, as Maker-5's materials function; the operations are
// @dlab5/inventory's store.
//
// Who may do what (the store asks the Actor):
//   reads, resolve a code                   the home's owners and dhc-admins
//   check in and out, move, put in, link,
//   bind a blank label, the intake          the home's owners and dhc-admins
//   the catalogue, receive, adjust, retire,
//   labels, places, deletes                 the same: owners administer their own home
//
// A home is its tenant: tenantId is the homeId (h-…).

import type { AppSyncIdentityCognito, AppSyncResolverEvent } from "aws-lambda";
import { DynamoDBClient, ScanCommand } from "@aws-sdk/client-dynamodb";
import { marshall, unmarshall } from "@aws-sdk/util-dynamodb";
import "./profile";
import * as st from "@dlab5/inventory/store";
import { homeForPerson } from "../configurations-shared/access";
import type { HomeRow } from "../home-id/home-id";

type Args = { op?: string; args?: string | Record<string, unknown> };
const ddb = new DynamoDBClient({});

/** The homes this person owns (a handful; a scan with a filter, as edgeHomes). */
async function homesOf(sub: string): Promise<string[]> {
  const out: string[] = [];
  let start: Record<string, any> | undefined;
  do {
    const r = await ddb.send(new ScanCommand({
      TableName: process.env.DIGITALHOME_TABLE_NAME!, FilterExpression: "contains(#o, :sub)",
      ExpressionAttributeNames: { "#o": "owners" }, ExpressionAttributeValues: marshall({ ":sub": sub }), ExclusiveStartKey: start,
    }));
    for (const i of r.Items ?? []) { const h = unmarshall(i) as HomeRow; if (h.homeId) out.push(h.homeId); }
    start = r.LastEvaluatedKey;
  } while (start);
  return out;
}

const actorFor = (by: string, homes: string[]): st.Actor => {
  const tenants = new Set(homes);
  return { by, tenants, admin: (t) => tenants.has(t), usesSpace: () => false };
};

const READS = new Set(["articles", "article", "unit", "resolve", "boxes", "box", "categories", "intake", "intakeGet"]);

export const handler = async (event: AppSyncResolverEvent<Args>) => {
  const identity = event.identity as AppSyncIdentityCognito | undefined;
  if (!identity?.sub) throw new Error("Unauthenticated");
  const field = (event as unknown as { fieldName?: string }).fieldName ?? event.info?.fieldName;
  const op = String(event.arguments?.op ?? "");
  const raw = event.arguments?.args;
  const a = (typeof raw === "string" ? JSON.parse(raw || "{}") : raw ?? {}) as Record<string, any>;
  if (field === "inventory" && !READS.has(op)) throw new Error(`inventory: ${op} is a change`);
  const by = `user:${identity.username}`;
  const who = { sub: identity.sub, username: identity.username, groups: identity.groups || [] };
  try {
    // a scanned code names its home: the person's own homes are searched
    if (op === "resolve") {
      const homes = a.homeId ? [(await homeForPerson(a.homeId, who)).homeId!] : await homesOf(identity.sub);
      return JSON.stringify(await st.resolve(actorFor(by, homes), String(a.code ?? "")));
    }
    const t = (await homeForPerson(a.homeId, who)).homeId!;
    const actor = actorFor(by, [t]);
    const out = await (async () => {
      switch (op) {
        case "articles": return st.listArticles(actor, t, a.q ?? "", a.category ?? "");
        case "article": return st.article(actor, t, String(a.id));
        case "unit": return st.unit(actor, t, String(a.id));
        case "categories": return st.categories(actor, t);
        case "boxes": return st.listBoxes(actor, t, String(a.q ?? ""));
        case "box": return st.box(actor, t, String(a.id));
        case "saveArticle": return st.saveArticle(actor, t, a.article ?? {});
        case "deleteArticle": return st.deleteArticle(actor, t, String(a.id));
        case "receive": return st.receive(actor, t, String(a.articleId), a);
        case "adjust": return st.adjust(actor, t, String(a.articleId), Number(a.onHand), a.note);
        case "changeUnit": return st.changeUnit(actor, t, String(a.unitId), a);
        case "linkUnit": return st.linkUnit(actor, t, String(a.from), a.rel, String(a.to), a.note === undefined ? undefined : String(a.note));
        case "unlinkUnit": return st.unlinkUnit(actor, t, String(a.from), a.rel, String(a.to));
        case "mintCodes": return st.mintCodes(actor, t, Number(a.n), "dhc");
        case "bindCode": return st.bindCode(actor, t, String(a.code), String(a.kind), String(a.id));
        case "unbindCode": return st.unbindCode(actor, t, String(a.code));
        case "saveBox": return st.saveBox(actor, t, a.box ?? {});
        case "makeBoxes": return st.makeBoxes(actor, t, a);
        case "moveBox": return st.moveBox(actor, t, String(a.id), a);
        case "deleteBox": return st.deleteBox(actor, t, String(a.id));
        case "checkIn": return st.checkIn(actor, t, String(a.boxId), a);
        case "checkOut": return st.checkOut(actor, t, String(a.boxId), a);
        case "moveStock": return st.moveStock(actor, t, String(a.articleId ?? ""), a);
        case "intake": return st.intakeList(actor, t, String(a.status ?? ""));
        case "intakeGet": return st.intakeGet(actor, t, String(a.id));
        case "intakeAdd": return st.intakeAdd(actor, t, a);
        case "intakeAsk": return st.intakeAsk(actor, t, a);
        case "intakePhoto": return st.intakePhoto(actor, t, String(a.id), a);
        case "intakePhotoDone": return st.intakePhotoDone(actor, t, String(a.id), String(a.photoId), String(a.type ?? ""));
        case "intakeCheckIn": return st.intakeCheckIn(actor, t, String(a.id), a.suggestion, a.placeId);
        case "intakeDrop": return st.intakeDrop(actor, t, String(a.id));
        default: throw new st.Refused(`No operation ${op}.`);
      }
    })();
    return JSON.stringify(out ?? null);
  } catch (e) {
    if (e instanceof st.Refused || e instanceof st.BadCode) throw new Error(e.message);
    throw e;
  }
};
