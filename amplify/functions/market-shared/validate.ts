// A seller's catalogue, checked before it is saved: Turtle, only that seller's
// articles, and the marketplace shapes (schema/market, closed: no prices).

import N3 from "n3";
import rdf from "@zazuko/env-node";
import SHACLValidator from "rdf-validate-shacl";
import { SHAPES, FAMILIES, RANGES } from "./market.generated";
import { MAX_GRAPH_BYTES, articlePrefix } from "./rules";

export interface Verdict { ok: boolean; problems: string[]; triples: number; articles: number }

const ARTICLE = "https://digitalhome.cloud/pro#Article";
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
let shapes: ReturnType<typeof rdf.dataset> | undefined;

export async function validateListing(ttl: string, seller: string): Promise<Verdict> {
  const bad = (problems: string[], triples = 0): Verdict => ({ ok: false, problems, triples, articles: 0 });
  if (Buffer.byteLength(ttl, "utf8") > MAX_GRAPH_BYTES) return bad([`a catalogue is at most ${MAX_GRAPH_BYTES / 1024 / 1024} MB`]);
  let quads: N3.Quad[];
  try {
    quads = new N3.Parser().parse(ttl);
  } catch (err) {
    return bad([`not valid Turtle: ${(err as Error).message}`]);
  }
  const prefix = articlePrefix(seller);
  const problems: string[] = [];
  const outside = quads.find((q) => q.subject.termType !== "NamedNode" || !q.subject.value.startsWith(prefix));
  if (outside) problems.push(`a catalogue of ${seller} only describes ${prefix}… articles; ${outside.subject.value} is not one`);
  const subjects = new Set(quads.map((q) => q.subject.value));
  const typed = new Set(quads.filter((q) => q.predicate.value === RDF_TYPE && q.object.value === ARTICLE).map((q) => q.subject.value));
  const untyped = [...subjects].find((s) => !typed.has(s));
  if (untyped) problems.push(`${untyped} is not a dhp:Article`);
  // Other types (a vendor family class of schema/vendors) are the shapes' to
  // check; how a family's article relates to its range is checked here.
  problems.push(...rangeProblems(quads, prefix));
  if (problems.length) return bad(problems, quads.length);

  shapes ??= (() => { const d = rdf.dataset(); d.addAll(new N3.Parser().parse(SHAPES)); return d; })();
  const data = rdf.dataset();
  data.addAll(quads);
  const report = await new SHACLValidator(shapes, { factory: rdf as any }).validate(data);
  const short = (iri: string) => iri.replace("https://digitalhome.cloud/pro#", "dhp:").replace("https://digitalhome.cloud/ontology#", "dhc:")
    .replace("http://www.w3.org/1999/02/22-rdf-syntax-ns#type", "rdf:type");
  const found = [...new Set(report.results.map((r: any) => {
    const where = r.focusNode?.value?.slice(prefix.length) ?? "?";
    const what = r.message?.[0]?.value ?? "invalid";
    return r.path?.value ? `${where}: ${what} (${short(r.path.value)})` : `${where}: ${what}`;
  }))] as string[];
  return { ok: report.conforms, problems: found.slice(0, 50), triples: quads.length, articles: typed.size };
}

const DHC = "https://digitalhome.cloud/ontology#";
const name = (iri: string) => iri.replace(/^.*[#/]/, "");
const KNOWN = new Set(Object.values(RANGES).flatMap((r) => r.countries));

/**
 * An article of a vendor family (ADR 0026): one family at most, in its
 * family's range, sold only where that range is sold (an article may narrow
 * the range's countries, never widen them), and mounted on the range's system.
 */
export function rangeProblems(quads: N3.Quad[], prefix = ""): string[] {
  const problems: string[] = [];
  const by = new Map<string, N3.Quad[]>();
  for (const q of quads) (by.get(q.subject.value) ?? by.set(q.subject.value, []).get(q.subject.value)!).push(q);
  for (const [s, qs] of by) {
    const where = s.slice(prefix.length);
    const of = (p: string) => qs.filter((q) => q.predicate.value === p).map((q) => q.object.value);
    const families = of(RDF_TYPE).filter((t) => FAMILIES[t]);
    if (families.length > 1) { problems.push(`${where}: one vendor family at most, not ${families.map(name).join(" and ")}`); continue; }
    if (!families.length) continue;
    const range = FAMILIES[families[0]];
    const stated = of(DHC + "inRange");
    if (stated.some((r) => r !== range)) problems.push(`${where}: a ${name(families[0])} is in ${name(range)}, not ${stated.filter((r) => r !== range).map(name).join(", ")}`);
    const r = RANGES[range];
    // a country no range knows is the shapes' to refuse, with their message
    const outside = of(DHC + "availableIn").filter((c) => KNOWN.has(c) && !r.countries.includes(c));
    if (outside.length) problems.push(`${where}: ${name(range)} is not sold in ${outside.map(name).join(", ")} (only ${r.countries.map(name).join(", ")})`);
    const foreign = r.mountsOn.length ? of(DHC + "mountsOn").filter((m) => !r.mountsOn.includes(m)) : [];
    if (foreign.length) problems.push(`${where}: ${name(range)} mounts on ${r.mountsOn.map(name).join(", ")}, not ${foreign.map(name).join(", ")}`);
  }
  return problems;
}
