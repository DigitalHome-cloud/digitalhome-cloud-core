/**
 * The electrical catalogue as the board designer uses it (darkfactory ADRs
 * 0026, 0027): a seller's articles as offers of agnostic components, what a
 * board's item needs, the search, and a bill of materials.
 *
 * Pure: the caller reads the sellers' graphs (market-shared/store) and hands
 * their articles in. An article offers its vendor family's agnostic class
 * (FAMILY_CLASS), in its own countries or else its range's. A proposed
 * article (dhp:status "proposed") is never offered: a seller accepts it first.
 */
import { FAMILY_CLASS, FAMILIES, RANGES } from "../market-shared/market.generated";
import type { Article } from "../market-shared/articles";
import type { Board, Boards, Item } from "./board";
import { PRACTICE } from "./practice.generated";

const DHC = "https://digitalhome.cloud/ontology#";
const local = (iri: string) => iri.replace(/^.*[#/]/, "");

export interface Offer {
  seller: string; reference: string; label: string; brand?: string;
  /** The agnostic class's local name: MiniatureCircuitBreaker, RCD, Enclosure … */
  cls: string; family: string; range: string; countries: string[]; mountsOn?: string;
  poles?: string; rating?: number; curve?: string; sensitivity?: number; rcdType?: string;
  modules?: number; rows?: number; modulesPerRow?: number; unverified?: boolean;
}

/** A seller's articles as offers; those of no vendor family (smart-home devices) and proposals are left out. */
export function offersOf(seller: string, articles: Article[]): Offer[] {
  const out: Offer[] = [];
  for (const a of articles) {
    const family = a.catalogue?.family;
    const cls = family && FAMILY_CLASS[family];
    if (!family || !cls || a.status === "proposed") continue;
    const range = FAMILIES[family];
    const v = a.catalogue!.values;
    const n = (k: string) => (typeof v[k]?.[0] === "number" ? (v[k][0] as number) : undefined);
    const s = (k: string) => (v[k]?.[0] !== undefined ? String(v[k][0]) : undefined);
    const own = (v.availableIn ?? []).map(String);
    const o: Offer = {
      seller, reference: a.reference, label: String(a.label ?? a.reference), cls: local(cls), family: local(family), range: local(range ?? ""),
      countries: own.length ? own : (RANGES[range]?.countries ?? []).map(local),
    };
    const set = <K extends keyof Offer>(k: K, x: Offer[K] | undefined) => { if (x !== undefined) o[k] = x; };
    set("brand", a.brand !== undefined ? String(a.brand) : undefined);
    set("mountsOn", s("mountsOn") ?? (RANGES[range]?.mountsOn[0] ? local(RANGES[range].mountsOn[0]) : undefined));
    set("poles", s("poles")); set("rating", n("ratedCurrent")); set("curve", s("tripCurve"));
    set("sensitivity", n("sensitivityMA")); set("rcdType", s("rcdType")); set("modules", n("moduleWidth"));
    set("rows", n("rows")); set("modulesPerRow", n("modulesPerRow"));
    if (a.status === "unverified") o.unverified = true;
    out.push(o);
  }
  return out;
}

/** Is it sold in the country (FR, DE, BE)? */
export const availableIn = (o: Offer, country: string) => o.countries.includes(`Country_${country.toUpperCase()}`);

/** What a search or an item asks for. Poles: any of them will do. */
export interface Need {
  cls: string; poles?: string[]; rating?: number; curve?: string; sensitivity?: number; rcdType?: string[];
  /** An enclosure: at least this many rows of at least this many modules. */
  rows?: number; modulesPerRow?: number;
}
/** The classes a search may name, and what each board item kind needs. */
export const CLASSES = ["MiniatureCircuitBreaker", "RCD", "RCBO", "SurgeProtector", "IsolatorSwitch", "Contactor", "Enclosure", "MeterCabinet", "CombBusbar"];

export function matches(o: Offer, n: Need): boolean {
  if (o.cls !== n.cls) return false;
  if (n.poles?.length && o.poles && !n.poles.includes(o.poles)) return false;
  if (n.rating !== undefined && o.rating !== undefined && o.rating !== n.rating) return false;
  if (n.curve && o.curve && o.curve !== n.curve) return false;
  if (n.sensitivity !== undefined && o.sensitivity !== undefined && o.sensitivity !== n.sensitivity) return false;
  if (n.rcdType?.length && o.rcdType && !n.rcdType.includes(o.rcdType)) return false;
  if (n.rows !== undefined && (o.rows ?? 0) < n.rows) return false;
  if (n.modulesPerRow !== undefined && (o.modulesPerRow ?? 0) < n.modulesPerRow) return false;
  return true;
}

/** The offers of the classes asked for, in a country, best first (verified, then the smallest enclosure that fits). */
export function search(offers: Offer[], country: string, n: Need, limit = 40): Offer[] {
  return offers.filter((o) => availableIn(o, country) && matches(o, n))
    .sort((a, b) => Number(Boolean(a.unverified)) - Number(Boolean(b.unverified))
      || (a.rows ?? 0) * (a.modulesPerRow ?? 0) - (b.rows ?? 0) * (b.modulesPerRow ?? 0)
      || a.seller.localeCompare(b.seller) || a.reference.localeCompare(b.reference))
    .slice(0, limit);
}

/** What one item of a board needs from the catalogue; null for what none sells (an unidentified device). */
export function needOf(it: Item, circuitPhase?: number): Need | null {
  const p = it.poles ?? (it.kind === "rcd" ? it.modules : 1);
  switch (it.kind) {
    case "rcd": {
      // an RCD of type A also does for AC; F and B for A; the stricter always does
      const stricter: Record<string, string[]> = { AC: ["AC", "A", "F", "B"], A: ["A", "F", "B"], F: ["F", "B"], B: ["B"], EV: ["EV", "B"] };
      return { cls: "RCD", rating: it.rating, sensitivity: it.sensitivity, poles: p >= 4 ? ["4P", "3P+N"] : ["2P", "1P+N"],
        rcdType: it.rcdType ? stricter[it.rcdType] ?? [it.rcdType] : undefined };
    }
    case "breaker": case "fuse":
      return { cls: "MiniatureCircuitBreaker", rating: it.rating, poles: (circuitPhase ?? (p >= 3 ? 3 : 1)) === 3 ? ["3P+N", "3P", "4P"] : ["1P+N", "1P", "2P"] };
    case "main_breaker": return { cls: "IsolatorSwitch", rating: it.rating };
    case "surge_protector": return { cls: "SurgeProtector" };
    case "contactor": return { cls: "Contactor", rating: it.rating };
    default: return null;
  }
}
export const needOfBoard = (b: Board): Need =>
  b.kind === "cabinet" ? { cls: "MeterCabinet" } : { cls: "Enclosure", rows: b.rows, modulesPerRow: b.modulesPerRow };

export interface Line {
  board: string; item: string; label: string; need: Need | null;
  article?: { seller: string; reference: string; label: string; unverified?: boolean };
  /** Why there is none, or why the one assigned does not do. */
  problem?: string; alternatives?: number;
  /** The assigned article this one stands in for (DHC's equivalences), e.g. "hager/MFN716" not sold in the country. */
  equivalentOf?: string;
  /** Chosen as DHC's preferred article. */
  preferred?: boolean;
}
/** What the BOM takes from DHC's practice: equivalent articles and preferred ones, as "seller/reference". */
export interface BomPractice { equivalent: Record<string, string[]>; preferred: string[] }
const keyOf = (o: { seller: string; reference: string }) => `${o.seller}/${o.reference}`;

/**
 * A bill of materials for the home's boards: each enclosure and item with its
 * article. An article assigned to an item is kept when it is on offer in the
 * country and fits; when it is not sold there, an equivalent of DHC's practice
 * that is sold and fits stands in for it. Otherwise the best match of the
 * sellers asked for: on one board the mounting system of its first article,
 * then DHC's preferred articles.
 */
export function bom(b: Boards, offers: Offer[], country: string, sellers?: string[], practice: BomPractice = PRACTICE): { lines: Line[]; unmatched: number } {
  const preferred = new Set(practice.preferred);
  const pool = offers.filter((o) => availableIn(o, country) && (!sellers?.length || sellers.includes(o.seller)));
  const lines: Line[] = [];
  const phaseOf = new Map(b.circuits.map((c) => [c.id, c.phase]));
  for (const board of b.boards) {
    let system: string | undefined;
    const pick = (n: Need | null, assigned?: { seller: string; reference: string }): Pick<Line, "article" | "problem" | "alternatives" | "equivalentOf" | "preferred"> => {
      if (!n) return { problem: "not a catalogue item" };
      if (assigned) {
        const o = offers.find((x) => x.seller === assigned.seller && x.reference === assigned.reference);
        if (!o) return { problem: `${assigned.seller} ${assigned.reference} is no article on offer` };
        if (!availableIn(o, country)) {
          const stand = (practice.equivalent[keyOf(o)] ?? []).map((k) => offers.find((x) => keyOf(x) === k))
            .find((x): x is Offer => Boolean(x && availableIn(x, country) && matches(x, n)));
          if (!stand) return { problem: `${o.reference} is not sold in ${country}` };
          system ??= stand.mountsOn;
          return { article: { seller: stand.seller, reference: stand.reference, label: stand.label, ...(stand.unverified ? { unverified: true } : {}) }, equivalentOf: keyOf(o) };
        }
        if (!matches(o, n)) return { problem: `${o.reference} does not fit (${o.cls}${o.rating ? ` ${o.rating} A` : ""})` };
        system ??= o.mountsOn;
        return { article: { seller: o.seller, reference: o.reference, label: o.label, ...(o.unverified ? { unverified: true } : {}) } };
      }
      const all = search(pool, country, n, 200);
      if (!all.length) return { problem: "no article on offer" };
      const inSystem = system ? all.filter((o) => o.mountsOn === system) : all;
      const from = inSystem.length ? inSystem : all;
      const best = from.find((o) => preferred.has(keyOf(o))) ?? from[0];
      system ??= best.mountsOn;
      return { article: { seller: best.seller, reference: best.reference, label: best.label, ...(best.unverified ? { unverified: true } : {}) },
        alternatives: all.length - 1, ...(preferred.has(keyOf(best)) ? { preferred: true } : {}) };
    };
    // the items first, so the enclosure follows their mounting system
    const items: Line[] = board.items.filter((i) => i.modules > 0 || i.kind === "main_breaker").map((it) => {
      const n = needOf(it, it.circuit ? phaseOf.get(it.circuit) : undefined);
      return { board: board.id, item: it.id, label: it.label, need: n, ...pick(n, it.article) };
    });
    const n = needOfBoard(board);
    lines.push({ board: board.id, item: board.id, label: board.label, need: n, ...pick(n, board.article) }, ...items);
  }
  return { lines, unmatched: lines.filter((l) => l.need && !l.article).length };
}

