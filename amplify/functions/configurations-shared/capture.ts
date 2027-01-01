// The desktop's and claude.ai's side of recording a home's as-is (darkfactory
// ADR 0029). The caller has already been allowed for the home.
//
//   homeCapture(homeId, op, args)
//     links                    the home's walks: their links, status, counts (the inbox)
//     draft {id}               a walk's entries and comments
//     photo {sha256, size}     a photo or video of the home's vault: "thumb" (its
//                              thumbnail as base64, small) or "full" (a 5-minute link)
//   changeHomeCapture(homeId, op, args)
//     createLink {label?, hours?, source?, stage?}  a new walk: its link, with the token once;
//                                       source: an open option, or "live" (default: see sourceOf);
//                                       stage: observe, design, build or run
//     withdrawLink {id}                 the link stops; the draft stays
//     comment {id, entry?, text}        a comment on the walk or one entry
//     status {id, status, option?}      submitted ↔ open, taken (into an option), done
//
// A chat (claude.ai) reads, comments and sets the status; links are the site's.

import { GetObjectCommand } from "@aws-sdk/client-s3";
import { awsClients } from "../graph-store/store";
import { homeVault } from "../home-vault-shared/store";
import { BadRequest } from "./rules";
import { CaptureRefused, comment, shownLink, type Status } from "../capture-shared/capture";
import { captures } from "../capture-shared/store";
import { store as configs } from "./store";

type Args = Record<string, unknown>;
export const CHAT_CAPTURE_OPS = new Set(["links", "draft", "photo", "comment", "status"]);
const SHA256 = /^[0-9a-f]{64}$/;

const wrap = async <T>(f: () => Promise<T>) => {
  try { return await f(); } catch (e) { if (e instanceof CaptureRefused) throw new BadRequest(e.message); throw e; }
};

export async function read(home: string, op: string, a: Args) {
  return wrap(async () => {
    const s = captures();
    switch (op) {
      case "links": return { walks: (await s.list(home)).map(shownLink) };
      case "draft": {
        const row = await s.ofHome(home, a.id);
        return { walk: shownLink(row), ...(await s.readDraft(row)) };
      }
      case "photo": {
        const sha = String(a.sha256 ?? "").toLowerCase();
        if (!SHA256.test(sha)) throw new BadRequest("sha256 names a photo of the vault");
        const it = await homeVault().item(home, sha);
        if (!it || (it.kind !== "photo" && it.kind !== "video")) throw new BadRequest(`No photo ${sha.slice(0, 12)}… in this home's vault.`);
        if (a.size === "full") return { sha256: sha, name: it.name, kind: it.kind, contentType: it.contentType, size: it.size, url: await homeVault().url(home, sha) };
        if (!it.thumb) return { sha256: sha, name: it.name, kind: it.kind, thumb: null };
        const got = await awsClients().s3.send(new GetObjectCommand({ Bucket: process.env.STORAGE_BUCKET_NAME!, Key: `tenant/${home}/vault/derived/${sha}/thumb.webp` }));
        return { sha256: sha, name: it.name, kind: it.kind, thumb: { mimeType: got.ContentType === "image/jpeg" ? "image/jpeg" : "image/webp", data: Buffer.from(await got.Body.transformToByteArray()).toString("base64") } };
      }
      default: throw new BadRequest(`homeCapture: no op ${op} (links, draft, photo)`);
    }
  });
}

export async function change(home: string, smartHomeId: string | undefined, op: string, a: Args, by: string, site: string) {
  return wrap(async () => {
    const s = captures();
    switch (op) {
      case "createLink": {
        const { row, key } = await s.create(home, smartHomeId, a.label, a.hours, by, await sourceOf(home, a.source), a.stage);
        return { walk: shownLink(row), key, url: `${site.replace(/\/?$/, "/")}c/?k=${encodeURIComponent(key)}` };
      }
      case "withdrawLink": return { walk: shownLink(await s.withdraw(await s.ofHome(home, a.id))) };
      case "comment": {
        const row = await s.ofHome(home, a.id);
        const d = await s.readDraft(row);
        const c = comment(d, by, a.text, a.entry);
        await s.writeDraft(d);
        return { comment: c };
      }
      case "status": {
        const row = await s.ofHome(home, a.id);
        const status = String(a.status) as Status;
        if (!["open", "submitted", "taken", "done"].includes(status)) throw new BadRequest("status is open, submitted, taken or done");
        if (status === "taken" && !/^h-[a-z0-9]+-p[0-9]+$/.test(String(a.option ?? ""))) throw new BadRequest("taken names the option it went into");
        return { walk: shownLink(await s.setStatus(row, status, status === "taken" ? { option: String(a.option) } : {})) };
      }
      default: throw new BadRequest(`changeHomeCapture: no op ${op} (createLink, withdrawLink, comment, status)`);
    }
  });
}

/**
 * Where a new walk reads its rooms from: the option asked for (open, of this
 * home), "live" for the live configuration, or by default the newest open
 * baseline option, else the newest open option that is no scenario, else the live configuration.
 */
async function sourceOf(home: string, asked: unknown): Promise<string | undefined> {
  const open = (await configs().listOptions(home)).filter((o) => (o.status ?? "open") === "open");
  if (asked === "live") return undefined;
  if (asked !== undefined && asked !== null && asked !== "") {
    const o = open.find((x) => x.id === String(asked));
    if (!o) throw new BadRequest(`${asked} is no open option of this home`);
    return o.id;
  }
  const newest = (xs: typeof open) => xs.sort((x, y) => x.id.localeCompare(y.id, undefined, { numeric: true })).at(-1)?.id;
  // never a to-be scenario (ADR 0036): a walk looks at what is there
  return newest(open.filter((o) => o.purpose === "baseline")) ?? newest(open.filter((o) => !o.scenario));
}
