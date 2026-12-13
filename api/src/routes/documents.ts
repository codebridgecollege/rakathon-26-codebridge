// Uploads (step 6, slice a-1): one file per request to a case, the case's document list, the original of a stored
// upload, and removing an unprocessed upload. Every file is accepted. Where the org keeps content (UPLOAD_STORE_ORGS,
// UPLOAD_POLICY=store_unprocessed) every file's bytes go to R2, whatever its type; one the pipeline cannot read (its
// format, or over UPLOAD_MAX_BYTES, which is streamed to R2 without being read) is "stored, not read" and says why. In
// an org that keeps fixtures only (UPLOAD_POLICY=fixtures_only), only a registered synthetic fixture's bytes go to R2;
// any other file is only listed (name, size, uploader, time) with no content, hash or identity result kept, and the
// list says so. Design: step-6.md "As implemented".
import { Hono, type Context } from "hono";
import type { AppEnv } from "../types";
import { E, numVar } from "../http/errors";
import { limitOrThrow } from "../http/rate-limit";
import {
  IDENTITY_ALERT_CS,
  MAX_DOCUMENTS_PER_CASE,
  STATE_CS,
  UP,
  compareIdentity,
  fileKind,
  isDocx,
  fileNameOf,
  keepsContent,
  listedLine,
  mediaTypeOf,
  sizeCs,
  storedTypeOf,
  unreadReasonOf,
  UPLOAD_HARD_MAX_BYTES,
  uploadLine,
  uploadPolicy,
  WITHDRAW_REASONS,
  withdrawReason,
  type Identity,
  type UnreadReason,
} from "../domain/documents";
import { DomainError } from "@codebridge/domain/errors";
import { audit } from "../middleware/audit";
import { UNLOCKED_COND, caseDocuments, documentRow, fixtureByHash, uploadContext, type DocRow, type FixtureRow } from "../store/documents";
import { openCase } from "./access-check";
import { answer, caseFor, isoNow, label, newId, orgQuery, tx } from "./write-context";
import { orgKey } from "../store/sql";
import { cachePrefixesOf } from "../services/model-cache";
import { autoStart } from "./pipeline-start";
import { deleteCaseDrafts, startCaseMerge } from "../workflows/process-case";
import { pipelineListed } from "../services/page-reader";
import { scrubRunsOf } from "../store/case-merge";
import { LEGACY_ORG } from "../domain/orgs";

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

// Reads the body up to max bytes; one byte more stops reading and answers null, so the file is only listed.
async function readLimited(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const ch of chunks) {
    out.set(ch, at);
    at += ch.byteLength;
  }
  return out;
}

// What the page shows for a document. No R2 keys; the fixture's patient never leaves the server, only the result of
// the comparison does.
export function docOut(d: DocRow) {
  const reasons = d.readability_reasons_json ? (JSON.parse(d.readability_reasons_json) as string[]) : [];
  return {
    id: d.id,
    file: d.file_name,
    name: d.file_name,
    origin: d.origin,
    size: d.size_bytes,
    sha256: d.sha256,
    page_count: d.page_count,
    processing: d.processing,
    note: d.note_cs,
    type_cs: d.title_cs,
    doc_type: d.doc_type,
    doc_date: d.doc_date,
    fixture: !!d.fixture_id,
    // A listed file has no content on the server: nothing to process or show.
    content_stored: !!d.original_r2_key,
    // Why the pipeline does not read this document (migration 0024): with content_stored, it is "stored, not read";
    // without, only its name and size were kept. Null for a document the pipeline can read.
    unread_reason: d.unread_reason as UnreadReason | null,
    state: d.state,
    state_cs: d.state ? STATE_CS[d.state] ?? d.state : null,
    state_detail_cs: d.state_detail_cs,
    identity: d.identity,
    identity_cs: d.identity === "conflicts" ? IDENTITY_ALERT_CS : null,
    readability: d.readability,
    readability_reasons_cs: reasons,
    uploaded_by: d.uploaded_by_name,
    uploaded_at: d.created_at,
    // "phone" for a file sent through an upload session; the page shows "z telefonu" next to who and when.
    source: d.source,
    // current, superseded or withdrawn (migration 0013); a withdrawn document keeps its row and reason, not its content.
    lifecycle: d.lifecycle as "current" | "superseded" | "withdrawn",
    lifecycle_reason_cs: d.lifecycle_reason_cs,
    lifecycle_changed_at: d.lifecycle_changed_at,
  };
}

const levelOf = (all: DocRow[]): "full" | "partial" | "none" => {
  // A withdrawn or superseded document no longer counts towards what the case holds. A document the pipeline does not
  // read (unread_reason) stays 'stored', so it never counts as covered: the case is at most "partial".
  const docs = all.filter((d) => d.lifecycle === "current");
  if (!docs.length) return "none";
  const covered = docs.filter((d) => d.origin === "seed" ? d.processing === "processed" : d.state === "prepared" || d.state === "processed").length;
  return covered === docs.length ? "full" : covered ? "partial" : "none";
};

export type UploadCtx = NonNullable<Awaited<ReturnType<typeof uploadContext>>>;

// The checks shared by an upload and a removal: the case takes changes to its documents.
export function assertUnlocked(u: UploadCtx) {
  if (u.status === "closed" || u.approved) throw UP.locked();
}

// Where a file came from: the desktop's own upload, or a phone through an upload session (PHONE-UPLOAD.md). A phone
// file is stored and listed exactly as a desktop one, under the desktop user who opened the session.
export type UploadVia = { source: "phone"; sessionId: string } | null;

// The upload itself, after the route checked who may upload to the case and applied its rate limit: reads the body
// (or, over UPLOAD_MAX_BYTES where the org keeps content, streams it to R2), keeps what the org's policy keeps, lists
// anything else, and commits the row with its access-log line.
export async function receiveUpload(c: Context<AppEnv>, id: string, u: UploadCtx, breakGlass: string | null, via: UploadVia) {
  const max = numVar(c.env.UPLOAD_MAX_BYTES);
  const len = c.req.header("content-length");
  if (!len || !/^\d+$/.test(len)) throw UP.lengthRequired();
  const declared = Number(len);
  const name = fileNameOf(c.req.header("x-file-name"));
  const contentType = c.req.header("content-type") ?? null;
  const body = c.req.raw.body;
  if (declared > UPLOAD_HARD_MAX_BYTES) {
    await body?.cancel().catch(() => {});
    throw UP.tooLarge();
  }
  // An oversized file is not read into memory: where the org keeps content it is streamed to R2 (storeFile), else it is
  // listed without reading its body. An empty one has nothing to read.
  if (declared > max && body && uploadPolicy(c.env.UPLOAD_POLICY, c.var.viewer.org, c.env.UPLOAD_STORE_ORGS) === "store_unprocessed")
    return storeFile(c, id, u, breakGlass, via, { bytes: null, stream: body, declared, name, contentType });
  let bytes: Uint8Array | null = null;
  if (declared > 0 && declared <= max) bytes = await readLimited(body, max);
  else await body?.cancel().catch(() => {});
  if (bytes && bytes.length !== declared) throw E.badRequest();
  return storeFile(c, id, u, breakGlass, via, { bytes, declared, name, contentType });
}

// A download header for a stored name: an ASCII fallback (anything else as "_", no quote or backslash) and the RFC 8187
// UTF-8 form, which encodeURIComponent leaves short of (it keeps ' ( ) * ! as they are; "zprava (2).pdf" is common).
export const attachmentOf = (name: string) => {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const utf8 = encodeURIComponent(name).replace(/['()*!]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
};

/**
 * Streams a request body of a known length to R2 and hashes it on the way, so a file over UPLOAD_MAX_BYTES is stored
 * without being held in the Worker's memory. R2 needs the length up front: FixedLengthStream gives it, and fails the
 * put when the body is shorter or longer than declared. Each chunk is copied for the hash before it goes on, so the
 * digest never sees a buffer the R2 side has taken over. Answers the SHA-256 in hex, or throws (the caller deletes the
 * key).
 */
async function streamToR2(bucket: R2Bucket, key: string, body: ReadableStream<Uint8Array>, length: number, contentType: string): Promise<string> {
  const digest = new crypto.DigestStream("SHA-256");
  // A failed upload rejects the digest too; it is awaited only on success, so its rejection is handled here.
  digest.digest.catch(() => {});
  const hash = digest.getWriter();
  const tap = new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, ctl) {
      const copy = chunk.slice();
      ctl.enqueue(chunk);
      await hash.write(copy);
    },
    async flush() {
      await hash.close();
    },
  });
  const fixed = new FixedLengthStream(length);
  const piped = body.pipeThrough(tap).pipeTo(fixed.writable);
  const [put, pipe] = await Promise.allSettled([bucket.put(key, fixed.readable, { httpMetadata: { contentType } }), piped]);
  if (put.status === "rejected" || pipe.status === "rejected") {
    // A body shorter or longer than declared is the client's fault (400, final); anything else (R2 failing) is the
    // server's, so the caller may try again (a 5xx, which the phone page retries).
    const short = pipe.status === "rejected" || Number(digest.bytesWritten) !== length;
    await hash.abort().catch(() => {});
    if (short) throw E.badRequest();
    throw put.status === "rejected" ? put.reason : new Error("r2_put_failed");
  }
  return hex(await digest.digest);
}

/**
 * A file to store in a case: its bytes (null when too large to read), or the request body to stream to R2 (a file
 * over UPLOAD_MAX_BYTES where the org keeps content), its declared size, name and media type.
 */
export type IncomingFile = { bytes: Uint8Array | null; stream?: ReadableStream<Uint8Array>; declared: number; name: string; contentType: string | null };

/**
 * Stores one file in a case exactly as an upload: the same policy, repeat and name rules, identity check, access-log
 * line and automatic processing. Used by the upload route and by the NIS document import (routes/nis.ts), whose
 * documents then go through the same pipeline and case merge. `extra` adds statements to the same batch (the NIS
 * import's provenance row), so the document and what the caller records about it commit together.
 */
export async function storeFile(
  c: Context<AppEnv>,
  id: string,
  u: UploadCtx,
  breakGlass: string | null,
  via: UploadVia,
  f: IncomingFile,
  extra?: (t: ReturnType<typeof tx>, docId: string) => void,
) {
  const db = c.env.DB;
  const { bytes, declared, name } = f;
  const kind = bytes ? (isDocx(bytes) ? "docx" as const : fileKind(bytes)) : null;
  // Only a PDF can be a fixture; matching is by the bytes, so a renamed copy matches and an edited file does not.
  const sha0 = bytes && kind === "pdf" ? hex(await crypto.subtle.digest("SHA-256", bytes)) : null;
  const fx0 = sha0 ? await fixtureByHash(db, sha0) : null;
  const keeps = keepsContent(uploadPolicy(c.env.UPLOAD_POLICY, c.var.viewer.org, c.env.UPLOAD_STORE_ORGS), kind, fx0);
  // Content is kept only when there is some: an empty file, or an oversized NIS attachment (never fetched), is listed.
  const keep = keeps && declared > 0 && (!!bytes || !!f.stream);
  const unread = unreadReasonOf({ declared, keeps, content: !!bytes || !!f.stream, kind: f.stream ? null : kind });
  const stored = storedTypeOf(kind, bytes, name, f.contentType);
  const docId = `up-${newId()}`;
  const key = keep ? orgKey(c.var.viewer.org, `uploads/${id}/${docId}${stored.ext}`) : null;
  // A streamed file is hashed on its way to R2, so its object exists before the repeat check below; a repeat deletes it.
  let sha: string | null = null;
  if (key && f.stream) {
    try {
      sha = await streamToR2(c.env.DOCS, key, f.stream, declared, stored.mediaType);
    } catch (e) {
      await c.env.DOCS.delete(key).catch(() => {});
      throw e;
    }
  } else if (keep && bytes) sha = sha0 ?? hex(await crypto.subtle.digest("SHA-256", bytes));
  // Nothing derived from a file that is not kept stays on the server, not even its hash.
  const fx = keep ? fx0 : null;
  // A repeat upload (the same stored bytes, or a listed file of the same name) answers with the document already
  // there, so the page never shows a refusal for it. Seeded documents are not repeats: they are the case's own record.
  // From a phone, a listed file is a repeat only within its own session: phones name every camera photo "image.jpg",
  // so a later photo with an earlier one's name is a new file (stored as "image (2).jpg" below).
  const dup = await orgQuery(c, `SELECT id FROM documents WHERE org_id = ?org AND case_id = ?1 AND origin = 'upload' AND lifecycle = 'current' AND ((?2 IS NOT NULL AND sha256 = ?2)
         OR (?2 IS NULL AND sha256 IS NULL AND file_name = ?3 AND (?4 IS NULL OR upload_session_id = ?4))) LIMIT 1`, id, sha, name, via?.sessionId ?? null)
    .first<{ id: string }>();
  if (dup) {
    if (key && f.stream) await c.env.DOCS.delete(key).catch(() => {});
    return { document: docOut((await documentRow(db, c.var.viewer.org, dup.id))!), status: 200 as const, docId: dup.id, repeat: true };
  }
  // A different file under a name the case already has is kept under "name (2)", so it is stored, logged and checked
  // for the wrong patient like any other (UNIQUE(case_id, file_name)).
  const taken = new Set(
    (await orgQuery(c, "SELECT file_name FROM documents WHERE org_id = ?org AND case_id = ?1", id).all<{ file_name: string }>()).results.map((r) => r.file_name),
  );
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  let fileName = name;
  for (let n = 2; taken.has(fileName); n++) fileName = `${stem} (${n})${ext}`;

  const identity: Identity | null = fx && fx.fx_full_name ? compareIdentity({ full_name: fx.fx_full_name, birth_number: fx.fx_birth_number }, u) : fx ? "cannot_verify" : null;
  const at = isoNow();
  // R2 first, so D1 never points at a missing object; the batch below deletes nothing if it fails, so the object is
  // removed here (and the reset clears uploads/ in any case). A kept image (a phone photo of a page) is stored as it
  // came, under its own type; the pipeline converts it to a PDF in its own output, so the original stays unchanged.
  if (key && bytes) await c.env.DOCS.put(key, bytes, { httpMetadata: { contentType: stored.mediaType }, sha256: sha! });
  const t = tx(c, breakGlass).onConstraint(/UNIQUE constraint failed: documents\.org_id, documents\.case_id|documents_case_sha/, () => UP.duplicate());
  t.guard("unlocked", UNLOCKED_COND, [id, id], () => UP.locked());
  t.guard("count", "(SELECT COUNT(*) FROM documents WHERE org_id = ?org AND case_id = ? AND lifecycle = 'current') < ?", [id, MAX_DOCUMENTS_PER_CASE], () => UP.tooMany());
  t.run(
    `INSERT INTO documents (org_id, id, case_id, file_name, media_type, page_count, original_r2_key, sha256, size_bytes, origin, processing,
       uploaded_by, created_at, state, fixture_id, identity, title_cs, doc_type, doc_date, source, upload_session_id, unread_reason)
     VALUES (?org, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'upload', 'unprocessed', ?9, ?10, 'stored', ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)`,
    docId, id, fileName, keep ? stored.mediaType : mediaTypeOf(f.contentType ?? undefined), fx?.page_count ?? 0, key, sha, declared, c.var.viewer.id, at,
    fx?.fixture_id ?? null, identity, fx?.title_cs ?? null, fx?.doc_type ?? null, fx?.doc_date ?? null, via?.source ?? null, via?.sessionId ?? null, unread,
  );
  extra?.(t, docId);
  const phone = via?.source === "phone";
  t.audit({ action: "document.upload", what_cs: sha ? uploadLine(declared, sha, phone, kind, unread) : listedLine(declared, phone), case_id: id, target_type: "document", target_id: docId });
  // The reviewer sees that a document of another patient reached this case; the line names no one.
  if (identity === "conflicts")
    t.audit({ action: "document.identity_conflict", what_cs: "nahraný dokument patří podle registru ukázkových dat jinému pacientovi", case_id: id, target_type: "document", target_id: docId });
  try {
    await t.commit();
  } catch (e) {
    if (key) await c.env.DOCS.delete(key).catch(() => {});
    throw e;
  }
  // A kept file the pipeline reads is read at once where the pipeline runs for this org (team decision: process on
  // upload, the list shows "zpracovává se"); where PIPELINE_ORGS lists the org, and an open intake waits for its end.
  // A file it does not read stays "stored, not read" (autoStart skips it too).
  if (key && !unread) await autoStart(c, [docId], breakGlass);
  const row = await documentRow(db, c.var.viewer.org, docId);
  return { document: docOut(row!), status: 201 as const, docId, repeat: false };
}

export const documents = new Hono<AppEnv>()
  .post("/cases/:id/documents", async (c) => {
    const id = c.req.param("id");
    label(c, "nahrání dokumentu", id);
    const { breakGlass } = await caseFor(c, id, "document.upload");
    const u = await uploadContext(c.env.DB, c.var.viewer.org, id);
    if (!u) throw E.caseNotFound();
    assertUnlocked(u);
    if (u.doc_count >= MAX_DOCUMENTS_PER_CASE) throw UP.tooMany();
    await limitOrThrow(c, "RL_UPLOAD");
    const r = await receiveUpload(c, id, u, breakGlass, null);
    return answer(c, { document: r.document }, {}, r.status);
  })
  .get("/cases/:id/documents", async (c) => {
    const id = c.req.param("id");
    await openCase(c, id, "header");
    await audit(c, { action: "case.documents", case_id: id, what_cs: "zobrazil(a) seznam dokumentů" });
    const docs = await caseDocuments(c.env.DB, c.var.viewer.org, id);
    const parts = await c.var.stores.cases.documents(id);
    // The documents' own alerts (document_alerts: poor copy, another patient's identity), as Fluent ids with page
    // numbers; where the case merge runs (PIPELINE_ORGS) the case run carries them and the merge removes these rows.
    const alerts = (await orgQuery(c, "SELECT document_id, kind, message_id, args_json FROM document_alerts WHERE org_id = ?org AND case_id = ?1 ORDER BY document_id, rule", id)
      .all<{ document_id: string; kind: string; message_id: string; args_json: string }>()).results;
    return c.json({
      case_id: id,
      processing_level: levelOf(docs),
      documents: docs.map((d) => ({
        ...docOut(d),
        parts: parts.find((p) => p.id === d.id)?.parts ?? [],
        alerts: alerts.filter((a) => a.document_id === d.id).map((a) => ({ kind: a.kind, message: { id: a.message_id, args: JSON.parse(a.args_json) as Record<string, string> } })),
      })),
    });
  })
  // The original of a stored upload, as it came, for a file the pipeline does not read (the page images of a read one
  // are in the source viewer) and for any other stored upload. Always a download: an uploaded file of any type must
  // never act as a page of the app, so it is an attachment under nosniff (index.ts) and a sandbox policy. Clinical
  // content, so the same access as a page of the document, with one access-log line that names no file.
  .get("/documents/:id/original", async (c) => {
    const d = await documentRow(c.env.DB, c.var.viewer.org, c.req.param("id"));
    if (!d) throw UP.notFound();
    await openCase(c, d.case_id, "clinical");
    if (d.origin !== "upload" || d.lifecycle !== "current" || !d.original_r2_key) throw UP.noOriginal();
    const o = await c.env.DOCS.get(d.original_r2_key);
    if (!o) throw UP.noOriginal();
    await audit(c, { action: "document.original", case_id: d.case_id, document_id: d.id, what_cs: `stáhl(a) původní soubor dokumentu (${sizeCs(o.size)})` });
    return c.body(o.body, 200, {
      "Content-Type": o.httpMetadata?.contentType || "application/octet-stream",
      "Content-Length": String(o.size),
      "Content-Disposition": attachmentOf(d.file_name),
      "Content-Security-Policy": "sandbox",
    });
  })
  .delete("/documents/:id", async (c) => {
    const docId = c.req.param("id");
    const d = await documentRow(c.env.DB, c.var.viewer.org, docId);
    label(c, "odebrání nahraného dokumentu", d?.case_id ?? null);
    if (!d) throw UP.notFound();
    const { breakGlass } = await caseFor(c, d.case_id, "document.upload");
    const u = await uploadContext(c.env.DB, c.var.viewer.org, d.case_id);
    if (!u) throw E.caseNotFound();
    assertUnlocked(u);
    // A prepared or processed document is part of what the case shows; removing it would change the record under it.
    if (d.origin !== "upload" || d.state !== "stored") throw UP.notRemovable();
    const t = tx(c, breakGlass);
    t.guard("unlocked", UNLOCKED_COND, [d.case_id, d.case_id], () => UP.locked());
    t.guard("stored", "(SELECT state FROM documents WHERE org_id = ?org AND id = ?) = 'stored'", [docId], () => UP.notRemovable());
    t.run("DELETE FROM pages WHERE org_id = ?org AND document_id = ?1", docId);
    t.run("DELETE FROM document_parts WHERE org_id = ?org AND document_id = ?1", docId);
    t.run("DELETE FROM documents WHERE org_id = ?org AND id = ?1", docId);
    t.audit({ action: "document.remove", what_cs: "odebral(a) nahraný dokument", case_id: d.case_id, target_type: "document", target_id: docId });
    await t.commit();
    // The file goes with its row; a failed delete is left to the reset, which clears the org's uploads/.
    await deleteUploadObjects(c, c.var.viewer.org, d).catch(() => console.error(JSON.stringify({ route: "document.remove", r2: "delete_failed" })));
    return answer(c, { removed: docId });
  })
  // A processed (or failed) upload of another patient leaves the case. The row stays with its size, time, uploader,
  // identity result, reason, who and when (history, migration 0013's lifecycle), and so do the pipeline runs' rows;
  // everything of the other patient's document goes: the file, the run outputs, the page and part rows, the hash, and
  // the name and descriptive fields (a file name may name the patient). Design: step-6.md, "Taking a wrong patient's
  // document out of the case".
  .post("/documents/:id/withdraw", async (c) => {
    const docId = c.req.param("id");
    const d = await documentRow(c.env.DB, c.var.viewer.org, docId);
    label(c, "odebrání dokumentu z případu", d?.case_id ?? null);
    if (!d) throw UP.notFound();
    const { breakGlass } = await caseFor(c, d.case_id, "document.upload");
    const reason = withdrawReason(((await c.req.json().catch(() => ({}))) as { reason?: unknown }).reason);
    const u = await uploadContext(c.env.DB, c.var.viewer.org, d.case_id);
    if (!u) throw E.caseNotFound();
    assertUnlocked(u);
    // Seeded documents are the demo's own record (reset restores them, but not their deleted files); a stored upload
    // goes by DELETE; a document already out of the case stays as it is; an open intake decides on its files itself.
    if (d.origin !== "upload" || d.lifecycle !== "current" || d.state === "stored" || u.intake_open) throw UP.notWithdrawable();
    // A prepared document's facts sit in the case's prepared extraction, alerts and case row, which nothing rebuilds
    // yet; taking it out now would leave another patient's facts in the brief with sources that no longer open.
    if (d.state === "prepared") throw UP.preparedNotYet();
    await withdrawDocument(c, d.case_id, docId, breakGlass, {
      reasonCs: WITHDRAW_REASONS[reason],
      action: "document.withdraw",
      whatCs: "odebral(a) dokument z případu jako dokument jiného pacienta (obsah smazán)",
    });
    const row = await documentRow(c.env.DB, c.var.viewer.org, docId);
    return answer(c, { document: docOut(row!) });
  });

/**
 * Takes a document out of the case: everything of it goes (the file, the run outputs, the page and part rows, the hash,
 * the name and descriptive fields, its alerts, its model cache), older runs lose its content, waiting merges compose
 * again, and the case merge runs. The doctor's withdraw of another patient's document uses it, and so does the NIS
 * import when the NIS voids or removes a document it brought, or the patient is unlinked (routes/nis.ts). The caller
 * has checked who may do it and that the case is unlocked; the batch checks the document is current, not prepared and
 * not being read.
 */
export async function withdrawDocument(
  c: Context<AppEnv>,
  caseId: string,
  docId: string,
  breakGlass: string | null,
  // merge: false when the caller withdraws several documents and starts one merge for the case itself.
  o: { reasonCs: string; action: string; whatCs: string; extra?: (t: ReturnType<typeof tx>) => void; merge?: boolean },
): Promise<void> {
  const v = c.var.viewer;
  const withdrawnAt = isoNow();
  const t = tx(c, breakGlass).onConstraint(/a superseded or withdrawn document stays so/, () => UP.notWithdrawable());
  t.guard("unlocked", UNLOCKED_COND, [caseId, caseId], () => UP.locked());
  t.guard("current", "(SELECT lifecycle FROM documents WHERE org_id = ?org AND id = ?) = 'current'", [docId], () => UP.notWithdrawable());
  // A run still reading the file would write pages after the delete; it finishes or fails first.
  t.guard("no_run", "NOT EXISTS (SELECT 1 FROM pipeline_runs WHERE org_id = ?org AND document_id = ? AND state IN ('queued','running'))", [docId], () =>
    new DomainError(409, "pipeline_running", "Dokument se právě zpracovává; odeberte ho po dokončení."));
  t.guard("not_prepared", "(SELECT state FROM documents WHERE org_id = ?org AND id = ?) <> 'prepared'", [docId], () => UP.preparedNotYet());
  t.run("DELETE FROM pages WHERE org_id = ?org AND document_id = ?1", docId);
  t.run("DELETE FROM document_parts WHERE org_id = ?org AND document_id = ?1", docId);
  // The document's own alerts said what its pages showed; out of the case, they no longer apply.
  t.run("DELETE FROM document_alerts WHERE org_id = ?org AND document_id = ?1", docId);
  // The name gets a neutral stand-in that stays unique in the case (UNIQUE(case_id, file_name)).
  t.run(
    `UPDATE documents SET lifecycle = 'withdrawn', lifecycle_reason_cs = ?1, lifecycle_changed_at = ?2, lifecycle_changed_by = ?3,
       original_r2_key = NULL, sha256 = NULL, file_name = ?5, title_cs = NULL, doc_type = NULL, doc_date = NULL,
       readability_reasons_json = NULL, fixture_id = NULL, note_cs = NULL, state_detail_cs = NULL
     WHERE org_id = ?org AND id = ?4`,
    o.reasonCs, withdrawnAt, v.actor?.id ?? v.id, docId, `odebraný dokument ${docId.slice(-6)}`,
  );
  o.extra?.(t);
  t.audit({ action: o.action, what_cs: o.whatCs, case_id: caseId, target_type: "document", target_id: docId });
  await t.commit();
  // After the commit, so a refused withdraw deletes nothing. A failed delete is done again by the cron sweep
  // (sweepWithdrawn in scheduled.ts), so the log line's "obsah smazán" holds.
  await deleteDocumentObjects(c.env, v.org, caseId, docId, withdrawnAt).catch(() => console.error(JSON.stringify({ route: o.action, r2: "delete_failed" })));
  // The case's run is composed again without it, so its values leave the case view (current documents only).
  // Older runs of the case lose the document's content too; then the case's run is composed again without it.
  await scrubRunsOf(c.env, v.org, caseId, docId).catch(() => console.error(JSON.stringify({ route: o.action, runs: "scrub_failed" })));
  // A merge waiting between its steps holds a composed run that may quote the document: it goes, and that merge
  // composes again.
  await deleteCaseDrafts(c.env, v.org, caseId).catch(() => console.error(JSON.stringify({ route: o.action, drafts: "delete_failed" })));
  if (o.merge !== false && pipelineListed(c.env, v.org)) await startCaseMerge(c.env, { org: v.org, caseId, by: v.id, byActor: v.actor?.id ?? null });
}

// The document's own objects: its file (by the key its row stores) and the pipeline's outputs under its prefix, under
// the org and, for demo org A, also under the prefix used before orgs.
export async function deleteUploadObjects(c: Context<AppEnv> | { env: Env }, org: string, d: Pick<DocRow, "id" | "case_id" | "original_r2_key">) {
  const keys: string[] = d.original_r2_key ? [d.original_r2_key] : [];
  const prefixes = [orgKey(org, `uploads/${d.case_id}/${d.id}/`), ...(org === LEGACY_ORG ? [`uploads/${d.case_id}/${d.id}/`] : [])];
  for (const prefix of prefixes) {
    const listed = await c.env.DOCS.list({ prefix, limit: 1000 });
    keys.push(...listed.objects.map((o) => o.key));
  }
  if (keys.length) await c.env.DOCS.delete(keys);
}

// Everything R2 holds for one uploaded document, by prefix: the file itself (uploads/<case>/<doc>.pdf|.jpg|.png) and
// every run output and page copy (uploads/<case>/<doc>/...), under the org and, for demo org A, also under the prefix
// used before orgs. Document ids are unique ("up-" and a UUID), so the prefix without a slash catches nothing else.
// Listed page by page: a document read several times holds hundreds of objects.
//
// Issue #20: also the language model's cached answers about the document (they quote it, pseudonymized): its own
// folder, and the case's multi-document answers written up to `withdrawnAt`. A multi-document answer written after the
// withdraw cannot have read the document, so the cron retry of this delete leaves it.
export async function deleteDocumentObjects(env: Env, org: string, caseId: string, docId: string, withdrawnAt: string) {
  const [own, multi] = cachePrefixesOf(org, caseId, docId);
  const prefixes = [orgKey(org, `uploads/${caseId}/${docId}`), ...(org === LEGACY_ORG ? [`uploads/${caseId}/${docId}`] : []), own!];
  const until = Date.parse(withdrawnAt);
  for (const [prefix, keep] of [...prefixes.map((p) => [p, null] as const), [multi!, until] as const]) {
    let cursor: string | undefined;
    do {
      const listed = await env.DOCS.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
      const gone = listed.objects.filter((o) => keep === null || !(o.uploaded.getTime() > keep)).map((o) => o.key);
      if (gone.length) await env.DOCS.delete(gone);
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  }
}

export type { FixtureRow };
