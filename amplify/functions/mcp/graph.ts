import N3 from "n3";

/**
 * The twin as the MCP tools read it (darkfactory ADR 0022): a configuration's
 * Turtle parsed into an N3 store, and the few questions a chat asks of it.
 * Pure, so it is tested with a fixture graph.
 */

const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const LABELS = [
  "http://www.w3.org/2000/01/rdf-schema#label",
  "http://www.w3.org/2004/02/skos/core#prefLabel",
  "https://brickschema.org/schema/Brick#label",
  "http://schema.org/name",
];
const REC = "https://w3id.org/rec#";
const DHC = "https://digitalhome.cloud/ontology#";
const IS_PART_OF = REC + "isPartOf";
const LEVELS = new Set([REC + "Level", REC + "Building", REC + "Site", DHC + "Level", DHC + "Building"]);
const OUTDOOR = new Set([DHC + "OutdoorArea", DHC + "Garden", DHC + "ElectricalTechnicalSpace", REC + "OutdoorSpace"]);

/** The usual prefixes, to write an IRI short. */
export const PREFIXES: Record<string, string> = {
  dhc: DHC,
  rec: REC,
  brick: "https://brickschema.org/schema/Brick#",
  rdf: "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
  rdfs: "http://www.w3.org/2000/01/rdf-schema#",
  xsd: "http://www.w3.org/2001/XMLSchema#",
  schema: "http://schema.org/",
};

export const short = (iri: string): string => {
  for (const [p, ns] of Object.entries(PREFIXES)) if (iri.startsWith(ns)) return `${p}:${iri.slice(ns.length)}`;
  return iri;
};
export const long = (name: string): string => {
  const m = /^([a-z][\w-]*):(.+)$/i.exec(name);
  return m && PREFIXES[m[1]] ? PREFIXES[m[1]] + m[2] : name;
};

export type Graph = N3.Store;

export function parse(turtle: string): Graph {
  return new N3.Store(new N3.Parser().parse(turtle));
}

export function labelOf(g: Graph, iri: string): string | undefined {
  for (const p of LABELS) {
    const all = g.getObjects(iri, p, null).filter((o) => o.termType === "Literal") as N3.Literal[];
    const hit = all.find((o) => o.language === "en") ?? all.find((o) => !o.language) ?? all[0];
    if (hit) return hit.value;
  }
  return undefined;
}

const typesOf = (g: Graph, iri: string) => g.getObjects(iri, RDF_TYPE, null).map((o) => o.value);

export interface Thing {
  iri: string;
  label?: string;
  types: string[];
}
const thing = (g: Graph, iri: string): Thing => ({ iri, label: labelOf(g, iri), types: typesOf(g, iri).map(short) });

const isSpaceType = (t: string) =>
  OUTDOOR.has(t) || (t.startsWith(REC) && /(Room|Space|Zone)$/.test(t)) || (t.startsWith(DHC) && /(Room|Space|Zone|Area)$/.test(t));

/** The rooms and areas of a twin, each with the level it is part of. */
export function rooms(g: Graph): (Thing & { within?: string })[] {
  const out = new Map<string, Thing & { within?: string }>();
  for (const s of g.getSubjects(null, null, null)) {
    if (s.termType !== "NamedNode") continue;
    const types = typesOf(g, s.value);
    if (types.some((t) => LEVELS.has(t))) continue;
    const parent = g.getObjects(s, IS_PART_OF, null)[0]?.value;
    const inLevel = parent ? typesOf(g, parent).some((t) => LEVELS.has(t)) : false;
    if (types.some(isSpaceType) || inLevel) {
      out.set(s.value, { ...thing(g, s.value), ...(parent ? { within: labelOf(g, parent) ?? short(parent) } : {}) });
    }
  }
  return [...out.values()].sort((a, b) => (a.label ?? a.iri).localeCompare(b.label ?? b.iri));
}

/** How many things of each class: what the twin is made of. */
export function census(g: Graph, top = 20): { type: string; count: number }[] {
  const n = new Map<string, number>();
  for (const q of g.getQuads(null, RDF_TYPE, null, null)) n.set(q.object.value, (n.get(q.object.value) ?? 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1]).slice(0, top).map(([type, count]) => ({ type: short(type), count }));
}

export interface Find {
  type?: string;
  text?: string;
  predicate?: string;
  limit?: number;
}

/** Things by class (its subclasses written in the graph count too), by words of their label or IRI, or by a predicate they carry. */
export function find(g: Graph, q: Find): { total: number; things: Thing[] } {
  const type = q.type ? long(q.type) : undefined;
  const predicate = q.predicate ? long(q.predicate) : undefined;
  const words = (q.text ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const hits: Thing[] = [];
  const seen = new Set<string>();
  for (const s of g.getSubjects(null, null, null)) {
    if (s.termType !== "NamedNode" || seen.has(s.value)) continue;
    seen.add(s.value);
    if (type && !typesOf(g, s.value).some((t) => t === type || short(t) === q.type || t.endsWith(`#${q.type}`))) continue;
    if (predicate && g.countQuads(s, predicate, null, null) === 0) continue;
    if (words.length) {
      const hay = `${labelOf(g, s.value) ?? ""} ${s.value}`.toLowerCase();
      if (!words.every((w) => hay.includes(w))) continue;
    }
    hits.push(thing(g, s.value));
  }
  const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
  return { total: hits.length, things: hits.slice(0, limit) };
}

const term = (g: Graph, t: N3.Term) =>
  t.termType === "NamedNode" ? { iri: short(t.value), label: labelOf(g, t.value) }
  : t.termType === "Literal" ? { value: t.value, ...((t as N3.Literal).language ? { lang: (t as N3.Literal).language } : {}) }
  : { blank: t.value };

/** An IRI's triples, both ways: what it says and what points at it. */
export function describe(g: Graph, iri: string, limit = 150) {
  const full = long(iri);
  const out = g.getQuads(full, null, null, null).slice(0, limit).map((q) => ({ p: short(q.predicate.value), o: term(g, q.object) }));
  const into = g.getQuads(null, null, full, null).slice(0, limit).map((q) => ({ s: term(g, q.subject), p: short(q.predicate.value) }));
  return { iri: short(full), label: labelOf(g, full), types: typesOf(g, full).map(short), says: out, pointedAtBy: into, found: out.length + into.length > 0 };
}
