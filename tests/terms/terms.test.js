// Proposals of new T-Box terms (darkfactory ADR 0026): what is accepted as a
// proposal, without AWS. The T-Box itself is only changed by ontology_explorer.py.
import { describe, expect, it } from "vitest";
import { terms } from "../../scripts/tbox-terms.mjs";
import { TERMS } from "../../amplify/functions/terms-shared/tbox.generated.ts";
import { checkProposal, mayPropose, mayReview, proposalId, PROPOSAL_ID, MAX_TERMS } from "../../amplify/functions/terms-shared/terms.ts";

const P = `@prefix dhc: <https://digitalhome.cloud/ontology#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix owl: <http://www.w3.org/2002/07/owl#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix rec: <https://w3id.org/rec#> .
`;
const CLASS = `dhc:HeatPumpX a owl:Class ; rdfs:label "Heat pump"@en , "Wärmepumpe"@de ; rdfs:subClassOf dhc:ProtectionDevice .
`;
const PROP = `dhc:heatOutputKWX a owl:DatatypeProperty ; rdfs:label "heat output (kW)"@en ; rdfs:domain dhc:HeatPumpX ; rdfs:range xsd:decimal .
`;
const problems = (ttl) => checkProposal(P + ttl).problems.join(" | ");

describe("term proposals", () => {
  it("carries the T-Box's terms unchanged (run scripts/tbox-terms.mjs)", () => {
    expect(TERMS).toEqual(terms());
    expect(TERMS.Circuit).toBe("class");
    expect(TERMS.ratedCurrent).toBe("property");
    expect(TERMS.Country_DE).toBe("individual");
  });
  it("accepts new classes, properties and individuals that use known terms or each other", () => {
    const c = checkProposal(P + CLASS + PROP + `dhc:HeatPumpX_Air a dhc:HeatPumpX ; rdfs:label "an air heat pump"@en .`);
    expect(c.problems).toEqual([]);
    expect(c.ok).toBe(true);
    expect(c.terms.map((t) => [t.term, t.kind])).toEqual([["dhc:HeatPumpX", "class"], ["dhc:heatOutputKWX", "property"], ["dhc:HeatPumpX_Air", "individual"]]);
  });
  it("refuses changes to existing terms, and terms outside dhc:", () => {
    expect(problems(`dhc:Circuit rdfs:label "Stromkreis"@de .`)).toMatch(/already in the T-Box/);
    expect(problems(`rec:Thing a owl:Class ; rdfs:label "x"@en ; rdfs:subClassOf rec:Space .`)).toMatch(/Only dhc: terms/);
    expect(problems(`[] a owl:Class .`)).toMatch(/blank node/);
  });
  it("needs a type, an English label, a superclass for a class and a range for a property", () => {
    expect(problems(`dhc:FooX rdfs:label "foo"@en .`)).toMatch(/no rdf:type/);
    expect(problems(CLASS.replace('"Heat pump"@en , ', ""))).toMatch(/English label/);
    expect(problems(CLASS.replace(" ; rdfs:subClassOf dhc:ProtectionDevice", ""))).toMatch(/no rdfs:subClassOf/);
    expect(problems(CLASS + PROP.replace(" ; rdfs:range xsd:decimal", ""))).toMatch(/no rdfs:range/);
  });
  it("refuses dhc: terms that exist nowhere, and predicates the T-Box does not use", () => {
    expect(problems(CLASS.replace("dhc:ProtectionDevice", "dhc:NoSuchClass"))).toMatch(/dhc:NoSuchClass is neither in the T-Box nor proposed/);
    expect(problems(CLASS.replace(" .\n", " ; dhc:noSuchProp 1 .\n"))).toMatch(/dhc:noSuchProp is neither/);
    expect(problems(CLASS.replace(" .\n", " ; <http://example.org/price> 3 .\n"))).toMatch(/not used in the T-Box's terms/);
    expect(problems(`dhc:BadOne a dhc:NoClass ; rdfs:label "x"@en .`)).toMatch(/of dhc:NoClass, which is neither/);
  });
  it("refuses what is not Turtle, too much, or too many terms", () => {
    expect(checkProposal("not turtle {").problems[0]).toMatch(/Not valid Turtle/);
    expect(checkProposal("").problems[0]).toMatch(/empty/);
    expect(checkProposal(P + "#".repeat(70 * 1024)).problems[0]).toMatch(/at most 64 KB/);
    const many = Array.from({ length: MAX_TERMS + 1 }, (_, i) => `dhc:T${i}X a owl:Class ; rdfs:label "t"@en ; rdfs:subClassOf dhc:Circuit .`).join("\n");
    expect(problems(many)).toMatch(/At most 60 terms/);
  });
  it("names who may propose and who sees all, and mints ids", () => {
    expect(mayPropose(["dhc-professional"])).toBe(true);
    expect(mayPropose(["dhc-modelers"])).toBe(true);
    expect(mayPropose(["dhc-welcome", "dhc-standard"])).toBe(false);
    expect(mayPropose(null)).toBe(false);
    expect(mayReview(["dhc-professional"])).toBe(false);
    expect(mayReview(["dhc-admins"])).toBe(true);
    expect(PROPOSAL_ID.test(proposalId(new Date("2026-12-09T10:00:00Z"), "0a1b2c3d99"))).toBe(true);
    expect(proposalId(new Date("2026-12-09T10:00:00Z"), "0a1b2c3d99")).toBe("tp-20261209-0a1b2c3d");
  });
});
