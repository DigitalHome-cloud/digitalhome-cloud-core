// configurations — a home's configurations for the Portal (AppSync),
// darkfactory ADR 0018. The home's owners and dhc-admins only.
//
//   homeConfigurations(homeId)                                    live, versions (live/superseded/legacy), options
//   homeConfigurationGraph(homeId, id)                             a version or option: { id, kind, version, url }
//   createHomeConfigOption(homeId, basedOn, label)                 a planning option, a copy of basedOn
//   saveHomeConfigOption(homeId, option, baseVersion, key?)        step 1 (no key): where to PUT · step 2: keep it
//   promoteHomeConfigOption(homeId, option)                        the option becomes MMMM+1-0000
//   seedHomeConfiguration(homeId, ttl)                             the first live configuration, 0001-0000
//   addHomeConfigMinor(homeId, ttl, expectedLive?)                 MMMM-mmmm+1, additions only
//   withdrawHomeConfigVersion(homeId, id)                          a live major that changed nothing is taken back
//   mintHomeTags(homeId, count)                                    blank QR tags for the home (ADR 0018 point 10)
//   homeTag(tagId)                                                 a tag: its home and the item it stands for
//   bindHomeTag(tagId, item?)                                      bind it on site, rebind, or unbind (no item)
//   homeSpaces(homeId, id?, rules?)                                the spaces of a version or option, as a tree (ADR 0025)
//   changeHomeSpaces(homeId, option?, baseVersion?, ops, label?)   edits to an option's spaces, all or none
//   homeCadastre(homeId, id?, query?)                              parcels and buildings of the official cadastre around the home (ADR 0035, France)
//   importHomeCadastre(homeId, option?, baseVersion?, pick, label?)  the chosen ones into an option
//   homeBoards(homeId, id?, types?, lang?)                         the boards of a version or option, with findings (ADR 0027)
//   changeHomeBoards(homeId, option?, baseVersion?, ops, label?, lang?)  edits to an option's boards, all or none
//   homeBoardBom(homeId, id?, sellers?)                            a bill of materials from the sellers' catalogues
//   boardCatalogue(homeId, query)                                  articles on offer in the home's country
//   homeCapture(homeId, op, args?)                                 the home's walks (ADR 0029): links, draft, photo
//   changeHomeCapture(homeId, op, args?)                           createLink, withdrawLink, comment, status
//   homeNetwork(homeId, id?, types?, scan?, reservationLimit?)      the LAN, cabinets, findings, the edge's scan beside it (ADR 0032)
//   changeHomeNetwork(homeId, option?, baseVersion?, ops, label?)  edits to an option's network and devices, all or none
//   homeScenarios(homeId, op, args?)                                the to-be scenarios (ADR 0036): list, start, compare
//   changeHomeScenarios(homeId, op, args?)                          create, copy, update, labour, price, wish, decide

import type { AppSyncIdentityCognito, AppSyncResolverEvent } from "aws-lambda";
import { clientKindOf } from "../mcp-shared/clientName";
import { homeForPerson } from "../configurations-shared/access";
import * as api from "../configurations-shared/api";
import * as boards from "../configurations-shared/boards";
import * as tags from "../configurations-shared/tags";
import * as capture from "../configurations-shared/capture";
import * as cadastre from "../configurations-shared/cadastre";
import * as scenarios from "../configurations-shared/scenarios";
import * as network from "../configurations-shared/network";

const SITE_URL = process.env.SITE_URL || "http://localhost:8000/";

type Args = Record<string, unknown>;

/**
 * What claude.ai's token may do here (darkfactory ADR 0022): read, and work on
 * planning options. Making one live is the person's approval, on the site only
 * (ADR 0033); so are seeding, minors, withdrawals and tags.
 */
export const CHAT_FIELDS = new Set(["homeConfigurations", "homeConfigurationGraph", "createHomeConfigOption", "saveHomeConfigOption",
  "homeSpaces", "changeHomeSpaces", "homeBoards", "changeHomeBoards", "homeBoardBom", "boardCatalogue", "homeCapture", "changeHomeCapture",
  "homeNetwork", "changeHomeNetwork", "homeCadastre", "importHomeCadastre", "homeScenarios", "changeHomeScenarios"]);

export const handler = async (event: AppSyncResolverEvent<Args>) => {
  const identity = event.identity as AppSyncIdentityCognito | undefined;
  if (!identity?.sub) throw new Error("Unauthenticated");
  const field = (event as unknown as { fieldName?: string }).fieldName ?? event.info?.fieldName;
  const args = event.arguments || {};
  const who = { sub: identity.sub, username: identity.username, groups: identity.groups || [] };
  const by = `user:${identity.username}`;
  const kind = await clientKindOf(event.identity);
  if (kind === "unknown") throw new Error("Which app this comes from could not be told just now. Try again in a moment.");
  if (kind === "chat") {
    if (field === "promoteHomeConfigOption") throw new Error("An option is made live on the site, not from a chat.");
    if (!CHAT_FIELDS.has(String(field))) throw new Error("This is not done from a chat. Do it on the site.");
    if ((field === "homeCapture" || field === "changeHomeCapture") && !capture.CHAT_CAPTURE_OPS.has(String(args.op))) {
      throw new Error("Capture links are made and withdrawn on the site.");
    }
    if (field === "changeHomeScenarios" && !scenarios.CHAT_SCENARIO_OPS.has(String(args.op))) throw new Error("Which scenario is kept is decided on the site.");
  }
  // A tag names its home: look it up, then the same owners-only check.
  if (field === "homeTag" || field === "bindHomeTag") {
    const tag = await tags.getTag(args.tagId);
    if (!tag) throw new Error("No such tag");
    await homeForPerson(tag.homeId, who);
    return tags.publicTag(field === "homeTag" ? tag : await tags.bindTag(tag, args.item, by));
  }
  const row = await homeForPerson(args.homeId, who);
  const home = row.homeId!;
  switch (field) {
    case "homeConfigurations": return api.overview(home);
    case "homeConfigurationGraph": return api.get(home, args.id);
    case "createHomeConfigOption": return api.createOption(home, args, by);
    case "saveHomeConfigOption": return api.saveOption(home, args, by);
    case "promoteHomeConfigOption": return api.promote(home, args, by);
    case "seedHomeConfiguration": return api.seed(home, args, by);
    case "addHomeConfigMinor": return api.minor(home, args, by);
    case "withdrawHomeConfigVersion": return api.withdraw(home, args, by);
    case "mintHomeTags": return tags.mintTags(home, args.count, by);
    // AWSJSON: a string the client parses (a.json())
    case "homeSpaces": return JSON.stringify(await api.spaces(home, args));
    case "changeHomeSpaces": return JSON.stringify(await api.changeSpaces(home, args, by));
    case "homeCadastre": return JSON.stringify(await cadastre.find(row, args));
    case "importHomeCadastre": return JSON.stringify(await cadastre.take(row, args, by));
    case "homeBoards": return JSON.stringify(await boards.boards(home, row.smartHomeId, args, who.groups));
    case "changeHomeBoards": return JSON.stringify(await boards.changeBoards(home, row.smartHomeId, args, by, who.groups));
    case "homeNetwork": return JSON.stringify(await network.network(home, args));
    case "changeHomeNetwork": return JSON.stringify(await network.changeNetwork(home, args, by));
    case "homeScenarios": return JSON.stringify(await scenarios.read(home, row.smartHomeId, String(args.op), parsedArgs(args.args), who.groups));
    case "changeHomeScenarios": return JSON.stringify(await scenarios.change(home, row.smartHomeId, String(args.op), parsedArgs(args.args), by, who.groups));
    case "homeBoardBom": return JSON.stringify(await boards.boardBom(home, row.smartHomeId, args));
    case "boardCatalogue": {
      const q = typeof args.query === "string" ? JSON.parse(args.query) : (args.query ?? {});
      return JSON.stringify(await boards.catalogueSearch(row.smartHomeId, q));
    }
    case "homeCapture": return JSON.stringify(await capture.read(home, String(args.op), parsedArgs(args.args)));
    // a comment from claude.ai says so (claude:…); the person's own say user:…
    case "changeHomeCapture": return JSON.stringify(await capture.change(home, row.smartHomeId, String(args.op), parsedArgs(args.args), kind === "chat" ? `claude:${identity.username}` : by, SITE_URL));
    default: throw new Error(`configurations: unknown field ${field}`);
  }
};

const parsedArgs = (v: unknown): Args => {
  if (v === undefined || v === null || v === "") return {};
  const o = typeof v === "string" ? JSON.parse(v) : v;
  return o && typeof o === "object" ? (o as Args) : {};
};
