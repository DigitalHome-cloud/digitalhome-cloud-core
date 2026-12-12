/**
 * Proposals of new T-Box terms (darkfactory ADR 0026). claude.ai, or a person
 * on the site, drafts Turtle for dhc: terms the ontology lacks; the cloud
 * checks it and keeps it as a proposal. It never writes the T-Box: a person
 * pulls a proposal into schema/draft/ (scripts/term-proposals.mjs) and
 * promotes it with py-tools/ontology_explorer.py --promote, through review
 * and a deploy like any change of the ontology.
 *
 * Pure: the handler stores, this decides.
 */
import N3 from "n3";
import { TERMS } from "./tbox.generated";

export const DHC = "https://digitalhome.cloud/ontology#";
const RDF = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const RDFS = "http://www.w3.org/2000/01/rdf-schema#";
const OWL = "http://www.w3.org/2002/07/owl#";

export const MAX_BYTES = 64 * 1024;
export const MAX_TERMS = 60;
export const MAX_WHY = 2000;
/** Who may propose: the people who model, and professional plans. */
export const PROPOSERS = ["dhc-admins", "dhc-modelers", "dhc-professional"];
export const mayPropose = (groups: string[] | null | undefined) => (groups ?? []).some((g) => PROPOSERS.includes(g));
/** Who sees every proposal (the others see their own). */
export const mayReview = (groups: string[] | null | undefined) => (groups ?? []).some((g) => g === "dhc-admins" || g === "dhc-modelers");

const KIND: Record<string, Term["kind"]> = {
  [OWL + "Class"]: "class", [OWL + "ObjectProperty"]: "property", [OWL + "DatatypeProperty"]: "property",
  [OWL + "AnnotationProperty"]: "annotation",
};
/** The predicates a proposal may use besides dhc: ones. */
const ALLOWED = new Set([
  RDF + "type", RDFS + "subClassOf", RDFS + "subPropertyOf", RDFS + "label", RDFS + "comment", RDFS + "domain",
  RDFS + "range", OWL + "inverseOf", OWL + "equivalentClass", OWL + "disjointWith",
]);

export interface Term { term: string; kind: "class" | "property" | "annotation" | "individual"; label?: string }
export interface Checked { ok: boolean; problems: string[]; terms: Term[]; triples: number }

const local = (iri: string) => iri.slice(DHC.length);
const shortOf = (iri: string) => (iri.startsWith(DHC) ? `dhc:${local(iri)}` : iri);

/**
 * Check a proposal: Turtle about new dhc: terms only, each typed and labelled
 * in English, a class placed under a superclass, a property given a range,
 * and every dhc: term it uses existing in the T-Box or in the proposal.
 */
export function checkProposal(ttl: string): Checked {
  const fail = (problems: string[], triples = 0): Checked => ({ ok: false, problems, terms: [], triples });
  if (typeof ttl !== "string" || !ttl.trim()) return fail(["The Turtle is empty."]);
  if (Buffer.byteLength(ttl, "utf8") > MAX_BYTES) return fail([`A proposal is at most ${MAX_BYTES / 1024} KB.`]);
  let quads: N3.Quad[];
  try {
    quads = new N3.Parser().parse(ttl);
  } catch (err) {
    return fail([`Not valid Turtle: ${(err as Error).message}`]);
  }
  const problems: string[] = [];
  const subjects = new Map<string, N3.Quad[]>();
  for (const q of quads) {
    if (q.subject.termType !== "NamedNode" || !q.subject.value.startsWith(DHC)) {
      problems.push(`Only dhc: terms are proposed here; ${q.subject.termType === "NamedNode" ? q.subject.value : "a blank node"} is not one.`);
      continue;
    }
    (subjects.get(q.subject.value) ?? subjects.set(q.subject.value, []).get(q.subject.value)!).push(q);
  }
  if (subjects.size > MAX_TERMS) problems.push(`At most ${MAX_TERMS} terms in one proposal, not ${subjects.size}.`);

  const proposed = new Set([...subjects.keys()].map(local));
  const known = (iri: string) => !iri.startsWith(DHC) || iri.slice(DHC.length) in TERMS || proposed.has(iri.slice(DHC.length));
  const terms: Term[] = [];
  for (const [s, qs] of subjects) {
    const name = shortOf(s);
    if (local(s) in TERMS) {
      problems.push(`${name} is already in the T-Box. Propose new terms only; say in "why" what should change about an existing one.`);
      continue;
    }
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(local(s))) problems.push(`${name}: a name is letters, digits and _, starting with a letter.`);
    const types = qs.filter((q) => q.predicate.value === RDF + "type").map((q) => q.object.value);
    const kinds = types.map((t) => KIND[t]).filter(Boolean);
    const classOf = types.filter((t) => !KIND[t]);
    let kind: Term["kind"] | undefined = kinds[0];
    if (!kind && classOf.length) kind = "individual";
    if (!kind) { problems.push(`${name} has no rdf:type (owl:Class, owl:ObjectProperty, owl:DatatypeProperty, owl:AnnotationProperty, or a class for an individual).`); continue; }
    const en = qs.find((q) => q.predicate.value === RDFS + "label" && (q.object as N3.Literal).language === "en");
    if (!en) problems.push(`${name} needs an English label (rdfs:label "…"@en).`);
    if (kind === "class" && !qs.some((q) => q.predicate.value === RDFS + "subClassOf"))
      problems.push(`${name} is a class with no rdfs:subClassOf: anchor it under a dhc:, rec:, brick: or s223: class.`);
    if (kind === "property" && !qs.some((q) => q.predicate.value === RDFS + "range"))
      problems.push(`${name} is a property with no rdfs:range.`);
    if (kind === "individual") for (const c of classOf) if (!known(c)) problems.push(`${name} is of ${shortOf(c)}, which is neither in the T-Box nor proposed.`);
    for (const q of qs) {
      const p = q.predicate.value;
      if (!ALLOWED.has(p) && !p.startsWith(DHC)) problems.push(`${name}: ${p} is not used in the T-Box's terms.`);
      if (p.startsWith(DHC) && !known(p)) problems.push(`${name}: ${shortOf(p)} is neither in the T-Box nor proposed.`);
      if (q.object.termType === "NamedNode" && p !== RDF + "type" && !known(q.object.value))
        problems.push(`${name}: ${shortOf(q.object.value)} is neither in the T-Box nor proposed.`);
    }
    terms.push({ term: name, kind, ...(en ? { label: en.object.value } : {}) });
  }
  const unique = [...new Set(problems)];
  return { ok: !unique.length, problems: unique.slice(0, 40), terms, triples: quads.length };
}

/** A proposal's id: tp-<yyyymmdd>-<8 hex>. */
export const proposalId = (now: Date, random: string) => `tp-${now.toISOString().slice(0, 10).replace(/-/g, "")}-${random.slice(0, 8)}`;
export const PROPOSAL_ID = /^tp-\d{8}-[0-9a-f]{8}$/;
export const PREFIX = "ontology/proposals/";
export const keyOf = (id: string, ext: "ttl" | "json") => `${PREFIX}${id}.${ext}`;

export interface Proposal {
  id: string; at: string; by: string; via: "claude.ai" | "site"; why: string;
  status: "open" | "pulled" | "declined"; terms: Term[]; triples: number;
}
