// DigitalHome.Cloud's profile of the shared inventory (@dlab5/inventory,
// darkfactory ADR 0021): its own labels (HTTPS://PORTAL.DIGITALHOME.CLOUD/T/…,
// printed DHC), Maker-5's labels as foreign, the categories of
// schema/skos/inventory-concepts.ttl, rooms of the twin, and the blank tags of
// ADR 0018 point 10 (…/id/?t=t-…) kept working as aliases.
import { configure } from "@dlab5/inventory/profile";
import { CATEGORY_LIST } from "./categories.generated";

const TAG = /^https?:\/\/[^/\s]+(?:\/[a-z]{2})?\/id\/?\?t=(t-[abcdefghjkmnpqrstuvwxyz23456789]{10})$/i;

export const DHC = configure({
  labelHost: "PORTAL.DIGITALHOME.CLOUD",
  ownUrl: /^https?:\/\/(?:[a-z0-9-]+\.)*(?:digitalhome\.cloud|amplifyapp\.com)\/(?:[a-z]{2}\/)?t\/([0-9a-z]{6})\/?$/i,
  foreign: [{ system: "maker5", url: /^https?:\/\/(?:[a-z0-9-]+\.)*(?:maker5\.cloud|maker-5\.cloud)\/t\/([0-9a-z]{6})\/?$/i, mark: "M5" }],
  families: [{ code: "dhc", mark: "DHC" }],
  categories: CATEGORY_LIST.map((c) => ({ code: c.code, top: c.top, label: c.label as Record<string, string> })),
  rooms: true,
  alias: (raw) => {
    const m = TAG.exec(raw.trim());
    return m ? `tag:${m[1].toLowerCase()}` : null;
  },
});
