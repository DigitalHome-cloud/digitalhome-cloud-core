// terms — proposals of new T-Box terms (AppSync), darkfactory ADR 0026.
//
//   proposeTerms(turtle, why)   modelers, professional plans, admins — also from claude.ai:
//                               checks the Turtle and keeps it as a proposal
//   termProposals               the caller's own proposals; admins and modelers see all
//
// Nothing here writes the T-Box. A person pulls a proposal into schema/draft/
// (scripts/term-proposals.mjs) and promotes it with ontology_explorer.py.

import { randomBytes } from "node:crypto";
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { AppSyncIdentityCognito, AppSyncResolverEvent } from "aws-lambda";
import { clientKindOf } from "../mcp-shared/clientName";
import { checkProposal, keyOf, MAX_WHY, mayPropose, mayReview, PREFIX, proposalId, type Proposal } from "../terms-shared/terms";

const s3 = new S3Client({});
const Bucket = () => process.env.STORAGE_BUCKET_NAME!;

const read = async (Key: string) => (await (await s3.send(new GetObjectCommand({ Bucket: Bucket(), Key }))).Body!.transformToString());

export const handler = async (event: AppSyncResolverEvent<Record<string, any>>) => {
  const identity = event.identity as AppSyncIdentityCognito | undefined;
  if (!identity?.sub) throw new Error("Unauthenticated");
  const groups = identity.groups || [];
  const field = (event as unknown as { fieldName?: string }).fieldName ?? event.info?.fieldName;
  const args = event.arguments || {};
  const email = String((identity.claims as Record<string, unknown> | undefined)?.email ?? "");
  const by = email || `user:${identity.username}`;

  switch (field) {
    case "proposeTerms": {
      if (!mayPropose(groups)) throw new Error("Proposing terms for the ontology is for modelers, professional plans and admins.");
      const why = String(args.why ?? "").trim();
      if (!why) throw new Error("Say why the ontology needs these terms (why).");
      if (why.length > MAX_WHY) throw new Error(`"why" is at most ${MAX_WHY} characters.`);
      const turtle = String(args.turtle ?? "");
      const checked = checkProposal(turtle);
      if (!checked.ok) return JSON.stringify({ status: "invalid", problems: checked.problems });
      const kind = await clientKindOf(identity);
      const p: Proposal = {
        id: proposalId(new Date(), randomBytes(4).toString("hex")), at: new Date().toISOString(), by,
        via: kind === "chat" ? "claude.ai" : "site", why, status: "open", terms: checked.terms, triples: checked.triples,
      };
      const head = `# Proposal ${p.id} of new T-Box terms, ${p.at}, by ${p.by} (${p.via}).\n`
        + `# Why: ${why.replace(/\s+/g, " ")}\n# Not in the T-Box until pulled into schema/draft/ and promoted (ontology_explorer.py --promote).\n\n`;
      await s3.send(new PutObjectCommand({ Bucket: Bucket(), Key: keyOf(p.id, "ttl"), Body: head + turtle, ContentType: "text/turtle", IfNoneMatch: "*" }));
      await s3.send(new PutObjectCommand({ Bucket: Bucket(), Key: keyOf(p.id, "json"), Body: JSON.stringify(p), ContentType: "application/json", IfNoneMatch: "*" }));
      return JSON.stringify({ status: "ok", proposal: p });
    }
    case "termProposals": {
      const all = mayReview(groups);
      const out: Proposal[] = [];
      let token: string | undefined;
      do {
        const page = await s3.send(new ListObjectsV2Command({ Bucket: Bucket(), Prefix: PREFIX, ContinuationToken: token }));
        for (const o of page.Contents ?? []) {
          if (!o.Key?.endsWith(".json")) continue;
          const p = JSON.parse(await read(o.Key)) as Proposal;
          if (all || p.by === by) out.push(p);
        }
        token = page.NextContinuationToken;
      } while (token && out.length < 200);
      return JSON.stringify(out.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 100));
    }
    default:
      throw new Error(`Unknown field ${field}`);
  }
};
