import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { repoRoot, readTtl, parseToStore, namedNode } from '../_helpers/loadGraph.js';

const manifestPath = path.join(repoRoot, 'schema/cbox/cbox-manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

const tboxTtl = readTtl('schema/tbox/dhc-core.ttl');
const tboxStore = parseToStore(tboxTtl);

describe('C-Box manifest', () => {
  it('declares version 3.1.0 and ≥1 profile', () => {
    // 3.1.0 = one profile per EDITION, not per norm. Compliance is computed by
    // validating against each edition and comparing verdicts; a single profile
    // per norm cannot express that.
    expect(manifest.version).toBe('3.1.0');
    expect(manifest.profiles.length).toBeGreaterThan(0);
  });

  // France; Belgium from RGIE 1981 (a draft) and 2020 (an empty delta);
  // Germany from DIN VDE 0100, DIN 18015-1 and VDE-AR-N 4100 (illustrative,
  // darkfactory ADR 0027). BS 7671 (GB) was removed in v3.0.0. Keeping a
  // profile whose shapes or Norm no longer exist is the dangling-reference
  // failure the guards tests exist to prevent.
  it('contains the French, Belgian and German electrical profiles, one per edition', () => {
    const ids = manifest.profiles.map(p => p.id);
    expect(new Set(ids)).toEqual(new Set(['nfc15100-2015', 'nfc15100-2024', 'nfc14100-2008', 'rgie-1981', 'rgie-2020',
      'vde0100-2024', 'din18015-2020', 'vdearn4100-2019']));
  });

  it('every profile is French, Belgian or German', () => {
    for (const p of manifest.profiles) expect(['FR', 'BE', 'DE']).toContain(p.country);
  });

  // Nothing German here is taken from a published text; a person reading the
  // profile list must see that, as for the RGIE draft.
  it('the German profiles are marked illustrative and unverified', () => {
    for (const p of manifest.profiles.filter(x => x.country === 'DE')) {
      expect(p.unverified, p.id).toBeTruthy();
      expect(p.label.en, p.id).toMatch(/ILLUSTRATIVE/);
      expect(p.label.de, p.id).toMatch(/BEISPIEL/);
      expect(p.label.fr, p.id).toMatch(/ILLUSTRATIF/);
    }
  });

  // "buildsOn" mirrors the T-Box's dhc:buildsOn, which is what the template
  // validator walks; two copies drift unless compared.
  it('buildsOn agrees with the T-Box dhc:buildsOn', () => {
    const DHC = 'https://digitalhome.cloud/ontology#';
    const byEdition = Object.fromEntries(manifest.profiles.map(p => [p.edition.replace(/^dhc:/, DHC), p.id]));
    for (const p of manifest.profiles) {
      const tbox = [...tboxStore.match(namedNode(p.edition.replace(/^dhc:/, DHC)), namedNode(`${DHC}buildsOn`), null)]
        .map(q => byEdition[q.object.value] ?? q.object.value).sort();
      expect((p.buildsOn ?? []).slice().sort(), p.id).toEqual(tbox);
    }
  });

  // A draft profile says so where a person reads it, not only in a comment.
  it('the RGIE draft is marked unverified in its label and entry', () => {
    const p = manifest.profiles.find(x => x.id === 'rgie-1981');
    expect(p.unverified).toBeTruthy();
    expect(p.label.en).toMatch(/DRAFT/);
    expect(p.label.fr).toMatch(/BROUILLON/);
  });

  // The T-Box's dhc:shapesFile is authoritative; this manifest mirrors it so
  // downstream apps can enumerate profiles without parsing Turtle. Two copies
  // of one fact drift silently unless something compares them — and a manifest
  // pointing at the wrong edition's shapes would mislabel every verdict.
  it.each(manifest.profiles)('profile $id: edition + file agree with the T-Box dhc:shapesFile', (profile) => {
    const DHC = 'https://digitalhome.cloud/ontology#';
    expect(profile.edition, `${profile.id} names no edition`).toBeTruthy();
    const iri = profile.edition.replace(/^dhc:/, DHC);
    const declared = [...tboxStore.match(namedNode(iri), namedNode(`${DHC}shapesFile`), null)]
      .map(q => q.object.value);
    expect(declared, `${profile.edition} declares no dhc:shapesFile`).toHaveLength(1);
    expect(declared[0]).toBe(`cbox/${profile.file}`);
  });

  // A delta is meaningless alone — it must name what it sits on top of, and the
  // T-Box's dhc:supersedes is what build-abox.mjs actually walks to concatenate.
  it('every delta profile requires the profile of the edition it supersedes', () => {
    for (const p of manifest.profiles.filter(p => p.delta)) {
      expect(p.requires.length, `${p.id} is a delta but requires nothing`).toBeGreaterThan(0);
      for (const req of p.requires) {
        expect(manifest.profiles.map(x => x.id), `${p.id} requires unknown profile ${req}`).toContain(req);
      }
    }
  });

  it.each(manifest.profiles)('profile $id: file path resolves on disk', (profile) => {
    const full = path.join(path.dirname(manifestPath), profile.file);
    expect(fs.existsSync(full), `missing ${full}`).toBe(true);
  });

  it.each(manifest.profiles)('profile $id: norm IRI resolves in T-Box', (profile) => {
    const iri = profile.norm.replace(/^dhc:/, 'https://digitalhome.cloud/ontology#');
    const hits = [...tboxStore.match(namedNode(iri), null, null)];
    expect(hits.length, `T-Box has no triples with ${profile.norm}`).toBeGreaterThan(0);
  });

  it.each(manifest.profiles)('profile $id: has trilingual labels and required metadata', (profile) => {
    expect(profile.label.en).toBeTruthy();
    expect(profile.label.de).toBeTruthy();
    expect(profile.label.fr).toBeTruthy();
    expect(profile.country).toMatch(/^[A-Z]{2}$/);
    expect(profile.domain).toBe('electrical');
    expect(profile.version).toBeTruthy();
  });
});
