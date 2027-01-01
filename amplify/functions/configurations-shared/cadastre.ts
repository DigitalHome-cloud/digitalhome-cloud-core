/**
 * A home's plot from the official cadastre (darkfactory ADR 0035), for homes
 * in a country whose cadastre is built in: France so far. It looks around
 * the home's own plot once it has one, else its stored address, unless
 * another place is given; what is chosen goes into a planning option, like
 * every change to the spaces.
 */
import { CadastreRefused, importOps, search, type GetJson, type Pick } from "../cadastre-shared/cadastre";
import type { HomeRow } from "../home-id/home-id";
import { readSpatial, type Frame, type Parcel } from "../spatial-shared/spatial";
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

/** The parcels and buildings around the home, or around `query`'s address, parcel or point (at: [lon, lat]). */
export async function find(home: HomeRow, a: Args, get?: GetJson) {
  only(home);
  const q = parsed(a.query);
  const own = [home.addressLine1, home.postalCode, home.city].filter(Boolean).join(" ");
  const { parcels = [], frame } = readSpatial((await graphOf(home.homeId!, a.id)).ttl);
  const other = String(q.address ?? "").trim(), parcel = q.parcel ? String(q.parcel) : undefined;
  const at = Array.isArray(q.at) ? (q.at.map(Number) as [number, number]) : other || parcel ? undefined : middleOf(parcels, frame);
  return search({ address: other || own, postcode: other ? undefined : home.postalCode, at, parcel, radius: Number(q.radius) || undefined, kept: parcels.map((p) => p.ref) }, get);
}

/** The middle of the home's parcels, as lon and lat. */
export function middleOf(parcels: Parcel[], f?: Frame): [number, number] | undefined {
  const all = parcels.flatMap((p) => p.outlines.flat());
  if (!f || !all.length) return undefined;
  const mid = (i: 0 | 1) => (all.reduce((m, c) => Math.min(m, c[i]), Infinity) + all.reduce((m, c) => Math.max(m, c[i]), -Infinity)) / 2;
  return [f.lon + mid(0) * f.perX, f.lat + mid(1) * f.perY];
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
