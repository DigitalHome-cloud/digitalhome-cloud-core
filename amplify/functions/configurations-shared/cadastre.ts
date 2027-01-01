/**
 * A home's plot from the official cadastre (darkfactory ADR 0035), for homes
 * in a country whose cadastre is built in: France so far. Searched with the
 * home's own address unless another is given; what is chosen goes into a
 * planning option, like every change to the spaces.
 */
import { CadastreRefused, importOps, search, type GetJson, type Pick } from "../cadastre-shared/cadastre";
import type { HomeRow } from "../home-id/home-id";
import { readSpatial } from "../spatial-shared/spatial";
import { changeSpaces, graphOf } from "./api";
import { countryOf } from "./boards";
import { BadRequest } from "./rules";

type Args = Record<string, unknown>;
/** The countries whose cadastre is built in. */
export const CADASTRES = new Set(["FR"]);

const parsed = (v: unknown): Args => {
  let o: unknown;
  try { o = typeof v === "string" ? JSON.parse(v) : v; } catch { throw new BadRequest("That is not a list of parcels and buildings."); }
  return o && typeof o === "object" ? (o as Args) : {};
};
const only = (home: HomeRow) => {
  if (!CADASTRES.has(countryOf(home.smartHomeId))) throw new BadRequest("The cadastre is built in for homes in France only, so far.");
};

/** The parcels and buildings around the home (or the address in `query`). */
export async function find(home: HomeRow, a: Args, get?: GetJson) {
  only(home);
  const q = parsed(a.query);
  const own = [home.addressLine1, home.postalCode, home.city].filter(Boolean).join(" ");
  const kept = (readSpatial((await graphOf(home.homeId!, a.id)).ttl).parcels ?? []).map((p) => p.ref);
  return search({ address: String(q.address ?? "").trim() || own, parcel: q.parcel ? String(q.parcel) : undefined, radius: Number(q.radius) || undefined, kept }, get);
}

/** The chosen ones into an option; answers as changeSpaces does. */
export async function take(home: HomeRow, a: Args, by: string, get?: GetJson) {
  only(home);
  const g = await graphOf(home.homeId!, a.option);
  const tree = readSpatial(g.ttl);
  let ops;
  try { ops = await importOps(tree, parsed(a.pick) as Pick, new Date().toISOString().slice(0, 10), get); } catch (e) {
    if (e instanceof CadastreRefused) return { status: "invalid", option: a.option ? g.id : "", version: a.option ? Number(g.version) : 0, tree, problems: [e.message] };
    throw e;
  }
  // made for the graph just read: a newer one is a conflict
  return changeSpaces(home.homeId!, { option: a.option, baseVersion: a.option ? a.baseVersion ?? Number(g.version) : undefined, label: a.label, ops }, by, true);
}
