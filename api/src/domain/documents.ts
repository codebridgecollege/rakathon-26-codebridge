// Uploads (step 6, slice a-1): which files are stored, which of them the pipeline reads, which are only listed, how a
// registered fixture's patient is compared with the case's patient, and the Czech labels of a document's state. Pure:
// the route reads the body, the registry and the case, and passes them in.
import { DomainError, type DomainStatus } from "@codebridge/domain/errors";

// Two policies. fixtures_only keeps the content of a registered synthetic fixture only (decision 2026-10-17): any
// other file is accepted and listed by its name, size, uploader and time, so the demo never refuses an upload (user
// decision 2026-10-18), and the list says that only the name and size were kept (user decision 2026-12-13: the app
// must not tell its users a file was stored when it was not). store_unprocessed keeps every file's content, whatever
// its type or size; the pipeline reads only what it can (readableKind) and the rest is "stored, not read".
//
// Per org: UPLOAD_STORE_ORGS lists the orgs (comma-separated ids) whose uploads keep their content whatever
// UPLOAD_POLICY says. The deployed host lists every demo org (Soňa, 2026-11-05, for org A; the team for B and C), so
// the demo orgs must hold synthetic files only: anyone with a demo account can act in them. Juro takes responsibility
// for removing and reporting any uncleared data uploaded there (2026-12-13, DATA-PROTECTION.md).
export type UploadPolicy = "fixtures_only" | "store_unprocessed";
export const uploadPolicy = (v: string | undefined, org?: string, storeOrgs?: string): UploadPolicy => {
  const listed = String(storeOrgs ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (org && listed.includes(org)) return "store_unprocessed";
  return v === "store_unprocessed" ? "store_unprocessed" : "fixtures_only";
};

// The page promises 20 MB; per case, 40 documents is far above any referral we have seen.
export const MAX_DOCUMENTS_PER_CASE = 40;

const u = (status: DomainStatus, code: string, msg: string) => () => new DomainError(status, code, msg);

export const UP = {
  lengthRequired: u(411, "length_required", "Chybí velikost souboru (Content-Length)."),
  // Only when two uploads of the same file race; a plain repeat answers with the document already there.
  duplicate: u(409, "duplicate", "Tento dokument už je u případu nahraný."),
  locked: u(409, "case_locked", "Případ je uzavřený nebo má schválený závěr, nahrávání je uzamčeno."),
  tooLarge: u(413, "file_too_large", "Soubor je větší než 100 MB; server ho nepřijme."),
  notReadable: u(409, "document_not_readable", "Tento soubor asistent nečte (formát nebo velikost); nahrajte jej jako PDF."),
  noOriginal: u(404, "no_original", "U dokumentu není uložený původní soubor."),
  tooMany: u(409, "too_many_documents", `Případ má už ${MAX_DOCUMENTS_PER_CASE} dokumentů, další nelze nahrát.`),
  notFound: u(404, "document_not_found", "Dokument nebyl nalezen."),
  notRemovable: u(409, "document_not_removable", "Odebrat lze jen nahraný dokument, který se zatím nezpracoval."),
  notWithdrawable: u(409, "document_not_withdrawable", "Odebrat z případu lze jen nahraný dokument, který k případu ještě patří."),
  badReason: u(422, "invalid_input", "Důvod odebrání musí být „wrong_patient“."),
  preparedNotYet: u(409, "document_prepared", "Dokument s předem připravenými daty zatím nelze odebrat; jeho údaje jsou v souhrnu případu."),
  badName: u(422, "invalid_input", "Chybí název souboru (X-File-Name)."),
};

// Whether the bytes are kept: everything under store_unprocessed; under fixtures_only only a registered fixture's PDF
// (a referral fixture is read by the intake form, not kept as a document).
export function keepsContent(policy: UploadPolicy, kind: FileKind | null, fixture: { kind: string } | null): boolean {
  if (policy === "store_unprocessed") return true;
  return kind === "pdf" && !!fixture && fixture.kind !== "referral";
}

// What the pipeline reads: a PDF, a JPEG/PNG photo of a page, a Word document (.docx). The page reader turns a Word
// document into a PDF of its text (not its layout: LibreOffice would make the image several hundred MB larger). Other
// Office files (.doc, ODT, Excel) are not read; the doctor uploads a PDF instead. HEIC photos are not read either
// (PyMuPDF and Pillow cannot decode them without another library); phones send JPEG from a browser's file picker.
export const readableKind = (kind: FileKind | null) => kind === "pdf" || kind === "image" || kind === "docx";

// Why an upload's content is not read (documents.unread_reason, migration 0024). With content kept: "format" (the
// pipeline does not read this type) or "too_large" (over UPLOAD_MAX_BYTES, streamed to R2 without being read). With
// only the name and size kept: "not_kept" (the org keeps fixtures only), "empty" (nothing to keep), or "too_large" (an
// oversized NIS attachment, never fetched). The page words each reason; a document with one never counts as read.
export type UnreadReason = "format" | "too_large" | "empty" | "not_kept";
export function unreadReasonOf(x: { declared: number; keeps: boolean; content: boolean; kind: FileKind | null }): UnreadReason | null {
  if (x.declared === 0) return "empty";
  if (!x.keeps) return "not_kept";
  if (!x.content || x.kind === null) return "too_large";
  return readableKind(x.kind) ? null : "format";
}

// Above this the Cloudflare edge refuses the request before the Worker sees it (the request body limit of the Free and
// Pro plans); the route refuses it too, so a local run behaves as the deployed one.
export const UPLOAD_HARD_MAX_BYTES = 100 * 1000 * 1000;

export type FileKind = "pdf" | "image" | "docx" | "zip" | "other";

export const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

// A Word document is a zip holding word/document.xml; entry names are stored plainly in the zip's local headers and
// its directory at the end, so the file is judged by those, not by its name or declared type.
export function isDocx(bytes: Uint8Array): boolean {
  const latin = (b: Uint8Array) => new TextDecoder("latin1").decode(b);
  return latin(bytes.subarray(0, 4)) === "PK\u0003\u0004" && (latin(bytes.subarray(-262144)).includes("word/document.xml") || latin(bytes.subarray(0, 65536)).includes("word/document.xml"));
}

// The media type a listed file declared, as display data; anything malformed is stored as the generic type.
export const mediaTypeOf = (header: string | undefined) => {
  const t = String(header ?? "").split(";")[0]!.trim().toLowerCase();
  return /^[a-z0-9.+-]{1,60}\/[a-z0-9.+-]{1,80}$/.test(t) ? t : "application/octet-stream";
};

// Types the bytes decide (sniffed), and types a browser would run as a page or script. A declared type of the first
// kind that sniffing did not confirm is not trusted (a .doc renamed .pdf is not a PDF); the second kind is never stored,
// so a download of the original can never act as a page of the app.
const SNIFFED_TYPES = new Set(["application/pdf", "image/jpeg", "image/png", DOCX_TYPE]);
const ACTIVE_TYPE = /html|xml|svg|javascript|ecmascript|^text\/css$/;

// The type and extension a kept file is stored under: from its bytes where they say (PDF, JPEG, PNG, Word), else the
// declared type when plausible and the file name's extension when it is a plain one, else the generic ones.
export function storedTypeOf(kind: FileKind | null, head: Uint8Array | null, name: string, declared: string | null): { mediaType: string; ext: string } {
  if (kind === "pdf") return { mediaType: "application/pdf", ext: ".pdf" };
  if (kind === "image" && head) return imageType(head)!;
  if (kind === "docx") return { mediaType: DOCX_TYPE, ext: ".docx" };
  const t = mediaTypeOf(declared ?? undefined);
  const mediaType = SNIFFED_TYPES.has(t) || ACTIVE_TYPE.test(t) ? "application/octet-stream" : t;
  return { mediaType, ext: extOf(name) ?? ".bin" };
}

// A file name's extension, lower case, when it is 1 to 8 letters or digits; anything else (none, spaces, a path
// character) gives null.
export function extOf(name: string): string | null {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(name);
  return m ? `.${m[1]!.toLowerCase()}` : null;
}

// PDF by its bytes, never by the header or the extension. The PDF standard lets the header start within the first
// 1024 bytes, which some generators use.
export function fileKind(head: Uint8Array): FileKind {
  const s = new TextDecoder("latin1").decode(head.subarray(0, 1024));
  if (s.startsWith("PK\u0003\u0004")) return "zip";
  if (imageType(head)) return "image";
  return s.includes("%PDF-") ? "pdf" : "other";
}

// JPEG and PNG by their magic bytes; the stored object and its row carry this type, never the declared one.
export function imageType(head: Uint8Array): { mediaType: string; ext: string } | null {
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { mediaType: "image/jpeg", ext: ".jpg" };
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.every((b, i) => head[i] === b)) return { mediaType: "image/png", ext: ".png" };
  return null;
}

// The browser sends the name RFC 5987 encoded (encodeURIComponent). Only the base name is kept, without control
// characters; it is display data and never goes to the access log.
export function fileNameOf(header: string | undefined): string {
  let s = header ?? "";
  try {
    s = decodeURIComponent(s.replace(/^UTF-8''/i, ""));
  } catch {
    /* an undecodable name is shown as it came */
  }
  s = s.split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200);
  if (!s) throw UP.badName();
  return s;
}

export type Person = { full_name: string; name_as_written?: string | null; birth_number: string | null };
export type Identity = "matches" | "conflicts" | "cannot_verify";

// Names compare without case and order ("Lipenská Věra" is "Věra Lipenská"), with diacritics kept: two different people
// may differ only in them. The same rule as intakeOf() in the page.
export const nameKey = (n: string | null | undefined) =>
  String(n ?? "").toLocaleLowerCase("cs").split(/\s+/).filter(Boolean).sort().join(" ");
const rcKey = (rc: string | null | undefined) => String(rc ?? "").replace(/\D/g, "");

// The registry's patient of a fixture against the case's patient. A conflict is a different birth number or a different
// name where both are known; it is shown as an always-on alert and never resolved by the assistant.
export function compareIdentity(fixture: Person, patient: Person): Identity {
  const fr = rcKey(fixture.birth_number), pr = rcKey(patient.birth_number);
  const fn = nameKey(fixture.full_name);
  const pn = [nameKey(patient.full_name), nameKey(patient.name_as_written)].filter(Boolean);
  const rcKnown = !!fr && !!pr;
  const nameKnown = !!fn && pn.length > 0;
  if ((rcKnown && fr !== pr) || (nameKnown && !pn.includes(fn))) return "conflicts";
  return rcKnown || nameKnown ? "matches" : "cannot_verify";
}

// A difference in diacritics is reported too, so the wording states the mismatch, not that it is another person.
export const IDENTITY_ALERT_CS = "Jméno nebo rodné číslo v dokumentu se neshoduje s pacientem případu; ověřte, zda dokument patří tomuto pacientovi.";

// Why a processed upload leaves the case (documents.lifecycle = 'withdrawn', migration 0013): it is another patient's.
// A better scan of the same paper is 'superseded', a different action (EXTRACTION-FORMAT.md, "documents"). The Czech
// text is stored in lifecycle_reason_cs as the doctor reads it.
export const WITHDRAW_REASONS = {
  wrong_patient: "dokument jiného pacienta",
} as const;
export type WithdrawReason = keyof typeof WITHDRAW_REASONS;
export const withdrawReason = (v: unknown): WithdrawReason => {
  if (typeof v === "string" && v in WITHDRAW_REASONS) return v as WithdrawReason;
  throw UP.badReason();
};

export const STATE_CS: Record<string, string> = {
  stored: "nezpracováno",
  prepared: "připraveno předem (ukázková data)",
  queued: "zpracovává se",
  processing: "zpracovává se",
  processed: "zpracováno",
  failed: "zpracování selhalo",
};

// What the access log keeps of an upload: size and the start of the hash, never the name or the content.
export const sizeCs = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} kB` : `${(n / 1024 / 1024).toFixed(1).replace(".", ",")} MB`);
// The kind a stored file is logged as: what the pipeline reads by name, anything else as a file it does not read.
const KIND_CS: Record<string, string> = { pdf: "PDF", image: "obrázek", docx: "Word" };
export const uploadLine = (size: number, sha: string, phone = false, kind: FileKind | null = "pdf", unread: UnreadReason | null = null) =>
  `nahrál(a) dokument k případu${phone ? " z telefonu" : ""} (${unread === "too_large" ? "soubor nad limit čtení" : unread ? "soubor jiného formátu, nečte se" : KIND_CS[kind ?? ""] ?? "PDF"}, ${sizeCs(size)}, otisk ${sha.slice(0, 12)})`;
export const listedLine = (size: number, phone = false) =>
  `nahrál(a) soubor k případu${phone ? " z telefonu" : ""} (uložen jen název a velikost, ${sizeCs(size)})`;
