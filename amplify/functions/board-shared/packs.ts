/**
 * Template packs (darkfactory ADR 0028): verified board templates of one
 * country, with a preferred seller and the practice version they follow,
 * offered as articles of the platform's own seller, digitalhome-cloud. Who may
 * build from a pack's templates is a Cognito group; prices stay off the graph
 * (ADR 0016). Pure: the caller reads the seller's graph.
 */
import N3 from "n3";
import { articlePrefix } from "../market-shared/rules";

export const DHE = "https://digitalhome.cloud/practice#";
export const PACK_SELLER = "digitalhome-cloud";
/** The groups that may build from a pack's templates. */
export const PACK_USERS = ["dhc-admins", "dhc-professional"];

export interface Pack {
  reference: string; label: string; templates: string[]; countries: string[];
  preferredSeller?: string; practiceVersion?: string; unverified?: boolean;
}

/** The packs in the platform seller's graph; a proposed pack is not offered. */
export function packsOf(ttl: string, seller = PACK_SELLER): Pack[] {
  const g = new N3.Store(new N3.Parser().parse(ttl));
  const prefix = articlePrefix(seller);
  const one = (s: string, p: string) => g.getObjects(s, p, null)[0]?.value;
  const out: Pack[] = [];
  for (const s of g.getSubjects("http://www.w3.org/1999/02/22-rdf-syntax-ns#type", DHE + "TemplatePack", null)) {
    if (!s.value.startsWith(prefix)) continue;
    const status = one(s.value, "https://digitalhome.cloud/pro#status");
    if (status === "proposed") continue;
    const labels = g.getObjects(s.value, "http://www.w3.org/2000/01/rdf-schema#label", null);
    const p: Pack = {
      reference: one(s.value, "https://digitalhome.cloud/pro#reference") ?? decodeURIComponent(s.value.slice(prefix.length)),
      label: (labels.find((l) => (l as N3.Literal).language === "en") ?? labels[0])?.value ?? s.value.slice(prefix.length),
      templates: g.getObjects(s.value, DHE + "packTemplate", null).map((t) => t.value).sort(),
      countries: g.getObjects(s.value, DHE + "packCountry", null).map((t) => t.value.replace(/^.*Country_/, "")).sort(),
    };
    const pref = one(s.value, DHE + "preferredSeller"); if (pref) p.preferredSeller = pref;
    const ver = one(s.value, DHE + "practiceVersion"); if (ver) p.practiceVersion = ver;
    if (status === "unverified") p.unverified = true;
    out.push(p);
  }
  return out.sort((a, b) => a.reference.localeCompare(b.reference));
}

/** The pack a template is sold in, if any. */
export const packOf = (packs: Pack[], template: string) => packs.find((p) => p.templates.includes(template));

/** Why someone may not build from this template, or null. */
export function packRefusal(packs: Pack[], template: string, groups: string[]): string | null {
  const p = packOf(packs, template);
  if (!p || groups.some((g) => PACK_USERS.includes(g))) return null;
  return `${template.replace(/^.*\//, "")} is in the template pack "${p.label}", for DHC Professional.`;
}
