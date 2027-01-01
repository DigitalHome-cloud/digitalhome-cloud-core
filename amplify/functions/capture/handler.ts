// capture — the phone's side of recording a home's as-is (darkfactory ADR 0029).
// POST {op, …} with the link's token in x-capture-key. The token's link names
// the home and the draft; nothing else is reachable, nothing in a
// configuration changes.
//
//   hello                      the home's rooms and levels, its devices, the
//                              functions, and the draft so far
//   saveEntry {entry}          add or change a thing seen (room → function → device),
//                              a space itself, or on a design walk a wish
//   removeEntry {id}
//   photo {file}               where to PUT a photo or a short video (and its thumbnail) in the vault
//   photoDone {file}           it is there: keep it
//   submit                     hand the walk in: it goes to the home's inbox

import type { LambdaFunctionURLEvent, LambdaFunctionURLResult } from "aws-lambda";
import { graphOf } from "../configurations-shared/api";
import { readSpatial, type SpaceNode } from "../spatial-shared/spatial";
import { readDevices } from "../device-shared/device";
import { FUNCTIONS } from "../capture-shared/functions.generated";
import { CaptureRefused, linkRefusal, saveEntry, shownLink, type LinkRow } from "../capture-shared/capture";
import { captures } from "../capture-shared/store";
import { homeVault, type FileOffer } from "../home-vault-shared/store";
import { BadRequest } from "../configurations-shared/rules";

const MAX_BODY = 64 * 1024;
const json = (statusCode: number, body: unknown): LambdaFunctionURLResult => ({
  statusCode, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(body),
});

/** The rooms (and other spaces) a thing can be in, with their level, and the levels a new room can go on. */
export function placesOf(ttl: string) {
  const tree = readSpatial(ttl);
  const rooms: Array<{ iri: string; label: string; code?: string; cls: string; level?: string; levelLabel?: string; building?: string }> = [];
  const levels: Array<{ iri: string; label: string; building?: string }> = [];
  const walk = (n: SpaceNode, level?: SpaceNode, building?: SpaceNode, room?: SpaceNode) => {
    if (n.kind === "level") levels.push({ iri: n.iri, label: n.label, ...(building ? { building: building.label } : {}) });
    else if (n.kind !== "site" && n.kind !== "building") {
      // a zone in a room is picked as "Room · Zone"
      rooms.push({ iri: n.iri, label: n.kind === "zone" && room ? `${room.label} · ${n.label}` : n.label, ...(n.code ? { code: n.code } : {}), cls: n.cls, ...(level ? { level: level.iri, levelLabel: level.label } : {}), ...(building ? { building: building.label } : {}) });
    }
    for (const c of n.children) walk(c, n.kind === "level" ? n : level, n.kind === "building" ? n : building, n.kind === "room" ? n : undefined);
  };
  for (const n of [tree.site, ...tree.loose].filter(Boolean) as SpaceNode[]) walk(n);
  return { rooms, levels };
}

async function handle(row: LinkRow, op: string, body: Record<string, unknown>) {
  const store = captures();
  const home = row.homeId;
  const writing = op !== "hello";
  const why = linkRefusal(row, Date.now(), writing);
  if (why) return json(why.includes("handed in") ? 409 : 403, { error: why });
  switch (op) {
    case "hello": {
      // the walk's source: an open option (rooms designed, not yet live), else the live configuration
      let g = row.source ? await graphOf(home, row.source).catch(() => null) : null;
      if (!g || g.kind !== "option") g = await graphOf(home, null);
      const draft = await store.readDraft(row);
      return json(200, {
        link: shownLink(row), smartHomeId: row.smartHomeId ?? null, from: g.id || null, ...placesOf(g.ttl),
        devices: readDevices(g.ttl).map((d) => ({ iri: d.iri, label: d.label, functions: d.functions, room: d.room?.iri ?? null })),
        functions: FUNCTIONS, entries: draft.entries,
      });
    }
    case "saveEntry": {
      const draft = await store.readDraft(row);
      const e = saveEntry(draft, (body.entry ?? {}) as Record<string, unknown>, row.stage);
      await store.saveDraft(row, draft);
      return json(200, { entry: e, entries: draft.entries.length });
    }
    case "removeEntry": {
      const draft = await store.readDraft(row);
      const before = draft.entries.length;
      draft.entries = draft.entries.filter((x) => x.id !== body.id);
      if (draft.entries.length === before) throw new CaptureRefused("That entry is not in this walk.");
      await store.saveDraft(row, draft);
      return json(200, { entries: draft.entries.length });
    }
    case "photo": {
      const f = photoOf(body.file);
      const r = await homeVault().upload(home, [f], false);
      return json(200, r.files[0]);
    }
    case "photoDone": {
      const f = photoOf(body.file);
      const r = await homeVault().commit(home, { ...f, caption: `Recorded on a walk (${row.label})` }, `capture:${row.id}`);
      return json(200, { status: r.status, sha256: r.item.sha256 });
    }
    case "submit": {
      const draft = await store.readDraft(row);
      if (!draft.entries.length) throw new CaptureRefused("Nothing was recorded yet.");
      return json(200, { link: shownLink(await store.setStatus(row, "submitted")) });
    }
    default: return json(400, { error: `No such step: ${op}.` });
  }
}

const MB = 1024 * 1024;
/**
 * A photo as the phone offers it: a JPEG, PNG or WebP of at most 15 MB; or a
 * short video: an MP4, MOV or WebM of at most 200 MB. With a thumbnail (of a
 * video: stills of it) unless the phone could not make one.
 */
function photoOf(raw: unknown): FileOffer {
  const f = (raw ?? {}) as FileOffer;
  const name = String(f.name ?? ""), video = /\.(mp4|mov|webm)$/i.test(name);
  if (!video && !/\.(jpe?g|png|webp)$/i.test(name)) throw new CaptureRefused("A photo is a JPEG, PNG or WebP; a video an MP4, MOV or WebM.");
  if (!(Number(f.size) > 0 && Number(f.size) <= (video ? 200 : 15) * MB)) throw new CaptureRefused(video ? "A video is at most 200 MB: film about a minute at a time." : "A photo is at most 15 MB.");
  return { sha256: f.sha256, size: Number(f.size), name: f.name, contentType: f.contentType || (video ? "video/mp4" : "image/jpeg"), thumb: f.thumb !== false, ...(f.thumbType ? { thumbType: String(f.thumbType) } : {}), ...(f.takenAt ? { takenAt: String(f.takenAt) } : {}) };
}

export const handler = async (event: LambdaFunctionURLEvent): Promise<LambdaFunctionURLResult> => {
  const method = event.requestContext.http.method;
  if (method === "OPTIONS") return { statusCode: 204, body: "" };   // CORS is the URL's (backend.ts)
  if (method !== "POST") return json(405, { error: "POST only." });
  const raw = event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64").toString("utf8") : event.body ?? "";
  if (raw.length > MAX_BODY) return json(413, { error: "Too much at once." });
  let body: Record<string, unknown>;
  try { body = JSON.parse(raw || "{}"); } catch { return json(400, { error: "The body is JSON." }); }
  const key = event.headers?.["x-capture-key"] ?? event.headers?.["X-Capture-Key"];
  try {
    const row = await captures().byKey(key);
    if (!row) return json(403, { error: linkRefusal(null) });
    return await handle(row, String(body.op ?? ""), body);
  } catch (err) {
    if (err instanceof CaptureRefused || err instanceof BadRequest) return json(400, { error: (err as Error).message });
    console.error("[capture]", (err as Error).name, (err as Error).message);
    return json(500, { error: "Something went wrong; try again." });
  }
};
