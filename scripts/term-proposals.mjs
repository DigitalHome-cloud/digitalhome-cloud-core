// Proposals of new T-Box terms (darkfactory ADR 0026), for the people who keep
// the ontology. Reads them from the storage bucket with the AWS CLI.
//
//   node scripts/term-proposals.mjs list               --bucket <name>
//   node scripts/term-proposals.mjs show <tp-…>        --bucket <name>
//   node scripts/term-proposals.mjs pull <tp-…>        --bucket <name>
//   node scripts/term-proposals.mjs mark <tp-…> pulled|declined --bucket <name>
//
// pull appends the proposal's Turtle to schema/draft/dhc-core.ttl (created
// with the T-Box's prefixes when missing) and prints the --promote command.
// Review the draft, add what it lacks (@de/@fr labels, designView), then
// promote with py-tools/ontology_explorer.py: the skill dhc-ontology-explorer,
// "Adding terms for a feature". The bucket may come from DHC_STORAGE_BUCKET.
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const here = new URL("..", import.meta.url).pathname;
const args = process.argv.slice(2);
const flag = args.indexOf("--bucket");
const bucket = flag >= 0 ? args.splice(flag, 2)[1] : process.env.DHC_STORAGE_BUCKET;
const [cmd, id, status] = args;
const ID = /^tp-\d{8}-[0-9a-f]{8}$/;
const PREFIX = "ontology/proposals/";
const die = (m) => { console.error(m); process.exit(2); };
if (!bucket) die("Name the storage bucket: --bucket <name> or DHC_STORAGE_BUCKET.");
const s3 = (...a) => execFileSync("aws", ["s3", ...a], { encoding: "utf8" });
const get = (key) => s3("cp", `s3://${bucket}/${key}`, "-");
const needId = () => { if (!ID.test(id ?? "")) die("Name a proposal: tp-yyyymmdd-xxxxxxxx."); };

const HEADER = `@prefix sh:      <http://www.w3.org/ns/shacl#> .
@prefix brick:   <https://brickschema.org/schema/Brick#> .
@prefix dcterms: <http://purl.org/dc/terms/> .
@prefix dhc:     <https://digitalhome.cloud/ontology#> .
@prefix owl:     <http://www.w3.org/2002/07/owl#> .
@prefix rdf:     <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix rdfs:    <http://www.w3.org/2000/01/rdf-schema#> .
@prefix rec:     <https://w3id.org/rec#> .
@prefix s223:    <http://data.ashrae.org/standard223#> .
@prefix xsd:     <http://www.w3.org/2001/XMLSchema#> .
`;

if (cmd === "list") {
  const keys = s3("ls", `s3://${bucket}/${PREFIX}`).split("\n").map((l) => l.trim().split(/\s+/).pop()).filter((k) => k?.endsWith(".json"));
  const all = keys.map((k) => JSON.parse(get(PREFIX + k))).sort((a, b) => b.at.localeCompare(a.at));
  if (!all.length) console.log("No proposals.");
  for (const p of all) console.log(`${p.id}  ${p.status.padEnd(8)} ${p.at.slice(0, 16)}  ${p.by} (${p.via})  ${p.terms.map((t) => t.term).join(", ")}\n    ${p.why}`);
} else if (cmd === "show") {
  needId();
  console.log(get(`${PREFIX}${id}.ttl`));
} else if (cmd === "pull") {
  needId();
  const p = JSON.parse(get(`${PREFIX}${id}.json`));
  const ttl = get(`${PREFIX}${id}.ttl`);
  const draft = `${here}schema/draft/dhc-core.ttl`;
  fs.mkdirSync(`${here}schema/draft`, { recursive: true });
  if (!fs.existsSync(draft)) fs.writeFileSync(draft, HEADER);
  fs.appendFileSync(draft, `\n${ttl.trim()}\n`);
  console.log(`Appended ${p.terms.length} terms of ${id} to schema/draft/dhc-core.ttl. Review it, then from repos/core:\n`);
  console.log(`  python3 py-tools/ontology_explorer.py ${p.terms.map((t) => `--promote ${t.term}`).join(" ")}\n`);
  console.log(`and afterwards: node scripts/term-proposals.mjs mark ${id} pulled --bucket ${bucket}`);
} else if (cmd === "mark") {
  needId();
  if (!["pulled", "declined"].includes(status)) die("mark <id> pulled|declined");
  const p = JSON.parse(get(`${PREFIX}${id}.json`));
  p.status = status;
  const tmp = `${process.env.TMPDIR || "/tmp"}/${id}.json`;
  fs.writeFileSync(tmp, JSON.stringify(p));
  s3("cp", tmp, `s3://${bucket}/${PREFIX}${id}.json`, "--content-type", "application/json");
  fs.rmSync(tmp);
  console.log(`${id}: ${status}`);
} else {
  die("node scripts/term-proposals.mjs list | show <id> | pull <id> | mark <id> pulled|declined  --bucket <name>");
}
