// The state chip of an uploaded file, shared by the case's upload list, the intake and the phone dialog. It says what
// the server did with the file, never more (user decision 2026-12-13, Juro: "we MUST NOT create a system that lies to
// its users"): on its way, not taken, only the name and size kept, stored but not read by the assistant, the
// pipeline's state where it runs, or uploaded.
import type { UploadDoc } from "@codebridge/api-client";
import type { Msg } from "../../lib/msg";

// A row as the lists hold it: the server's document, or a local row until the server answers (failed when it did not
// take the file).
export type ChipDoc = Partial<UploadDoc> & { name: string; local?: boolean; failed?: Msg | null };
export type Chip = { text: string; cls: string; title?: string };
type T = (id: string, args?: Record<string, string | number>) => string;

// The pipeline's states show only while it runs on the server; otherwise a stored file is "Nahráno".
const PIPE_STATES = ["queued", "processing", "processed", "failed"];

// The file name's extension as the doctor knows it (".doc"), or null when the name has none.
export const extOfName = (name: string) => /\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1]?.toLowerCase() ?? null;

export function uploadChip(d: ChipDoc, t: T, fmt: (m: Msg) => string, o: { pipeline: boolean }): Chip {
  if (d.lifecycle === "withdrawn") return { text: t("upload-withdrawn"), cls: "", title: d.lifecycle_reason_cs || "" };
  if (d.failed) return { text: t("upload-failed"), cls: "k-contradiction", title: fmt(d.failed) };
  // A local row (or an answer without the field, from an older server) has no verdict yet.
  if (d.local || d.content_stored === undefined) return { text: t("upload-sending"), cls: "" };
  if (!d.content_stored) {
    const title = d.unread_reason === "empty" ? t("upload-listed-empty") : d.unread_reason === "too_large" ? t("upload-listed-too-large") : t("upload-listed-title");
    return { text: t("upload-listed"), cls: "st-attention", title };
  }
  if (d.unread_reason) {
    const ext = extOfName(d.name);
    const title = d.unread_reason === "too_large" ? t("upload-unread-too-large") : ext ? t("upload-unread-format", { ext: `.${ext}` }) : t("upload-unread-format-unknown");
    return { text: t("upload-unread"), cls: "st-attention", title };
  }
  if (o.pipeline && d.state && PIPE_STATES.includes(d.state))
    return { text: d.state_cs || "", cls: d.state === "failed" ? "k-contradiction" : "st-done", title: d.state_detail_cs || "" };
  return { text: t("upload-done"), cls: "st-done" };
}
