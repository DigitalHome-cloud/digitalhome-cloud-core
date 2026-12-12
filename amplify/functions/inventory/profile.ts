// DigitalHome.Cloud's profile of the shared inventory (@dlab5/inventory,
// darkfactory ADR 0021): its own labels (HTTPS://PORTAL.DIGITALHOME.CLOUD/T/…,
// printed DHC), Maker-5's labels as foreign, the categories of
// schema/skos/inventory-concepts.ttl, rooms of the twin, and the blank tags of
// ADR 0018 point 10 (…/id/?t=t-…) kept working as aliases.
//
// Amended 2026-12-08: the tenant is the organisation that owns the homes, and
// each home is a space of it (spaces below). A home has no counted parts —
// every article is tracked unit by unit — and a device put into a place of
// another home becomes that home's.
import { configure, type Space } from "@dlab5/inventory/profile";
import { CATEGORY_LIST } from "./categories.generated";
import { homeFor } from "../configurations-shared/access";
import { homesOfOrg, orgOfHome, type Home } from "../organisations-shared/orgs";
import { HOME_ID } from "../home-id/home-id";

const spaceOf = (h: Home): Space => ({ id: h.homeId!, tenantId: h.organizationId!, name: h.smartHomeId, kind: "shared" });

const TAG = /^https?:\/\/[^/\s]+(?:\/[a-z]{2})?\/id\/?\?t=(t-[abcdefghjkmnpqrstuvwxyz23456789]{10})$/i;

export const DHC = configure({
  labelHost: "PORTAL.DIGITALHOME.CLOUD",
  ownUrl: /^https?:\/\/(?:[a-z0-9-]+\.)*(?:digitalhome\.cloud|amplifyapp\.com)\/(?:[a-z]{2}\/)?t\/([0-9a-z]{6})\/?$/i,
  foreign: [{ system: "maker5", url: /^https?:\/\/(?:[a-z0-9-]+\.)*(?:maker5\.cloud|maker-5\.cloud)\/t\/([0-9a-z]{6})\/?$/i, mark: "M5" }],
  families: [{ code: "dhc", mark: "DHC" }],
  categories: CATEGORY_LIST.map((c) => ({ code: c.code, top: c.top, label: c.label as Record<string, string> })),
  rooms: true,
  tracking: ["serial"],
  spacesFollowPlaces: true,
  // a home is a space of its organisation
  spaces: {
    get: async (id) => {
      if (!HOME_ID.test(id)) return null;
      const home = await homeFor(id).catch(() => null) as Home | null;
      if (!home) return null;
      await orgOfHome(home);
      return spaceOf(home);
    },
    ofTenant: async (orgId) => (await homesOfOrg(orgId)).filter((h) => h.homeId).map(spaceOf),
    seen: async () => ({}),
    active: () => true,
  },
  alias: (raw) => {
    const m = TAG.exec(raw.trim());
    return m ? `tag:${m[1].toLowerCase()}` : null;
  },
});
