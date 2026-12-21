<script setup lang="ts">
// Reading an uploaded document without AI (the server side is
// api/src/routes/pipeline.ts): Tesseract with the PDF text layer as a second reading, the readability check and the
// lab parser. The result is the assistant's reading, shown next to the prepared data; it never replaces what the case
// shows. The parent renders this only when the server has the pipeline on and the document is an uploaded file.
// Next to it, the AI part that follows the reading (ExtractDocumentWorkflow): waiting, reading, how many items it
// found, and in red, never hidden, when the model did not read the document or some of its pages, and why.
// A file the pipeline does not read (its format or size; the server's unread_reason) gets no button: the note says so
// and offers its original as a download, since it has no pages to open.
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useFluent } from "fluent-vue";
import type { AiStatus } from "@codebridge/api-client";
import { useApi } from "../../lib/api";
import { errorText } from "../../lib/writes";
import { useSessionStore } from "../../stores/session";
import Gap from "./Gap.vue";

type Run = {
  state?: string;
  finished_at?: string | null;
  error_code?: string;
  stage_cs?: string;
  label_cs?: string;
  readability_cs?: string;
  readability_reasons_cs?: string[];
  readability_alert_cs?: string;
  verify_count?: number;
  lab_points?: number;
  lab_unclear?: number;
  diff?: { same?: number; verify?: number; silent?: number; missing?: number };
};

// The poll interval: every 2 s for the first minute, then every 10 s up to about 15 minutes, each poll a logged read.
// Documents of one case queue on one page reader instance, so a reading started on upload may wait its turn.
const POLL_MS = 2000;
const POLL_SLOW_MS = 10000;
const POLLS_FAST = 30;
const POLLS = 114;

// `docId`: the stored document's ID (documents.id).
const props = defineProps<{ docId: string }>();
// "settled": a run this component followed has ended (the reading without AI, then the AI part), so a list that shows
// the document's state can load it again. `since`: the time the case run composed after it is at least as new as
// (null: unknown), so the case can wait for that run (stores/cases.ts refreshCase).
const emit = defineEmits<{ settled: [since: string | null] }>();
const { $t } = useFluent();
const session = useSessionStore();
const id = computed(() => props.docId);

const run = ref<Run | null>(null);
const ai = ref<AiStatus | null>(null);
const unread = ref<string | null>(null);
// The server's word that what is read here does not reach the case (a case on prepared data, a case merge that
// stored nothing), and that the merge after the newest reading is still going.
const leftOut = ref<string | null>(null);
const mergePending = ref(false);
const busy = ref(false);
const error = ref<string | null>(null);
// Bumped when the component goes away or the user changes, so a running poll loop sees it is stale and stops.
let gen = 0;

async function load(): Promise<Run | null> {
  const mine = gen;
  try {
    const r = await useApi().pipeline(id.value);
    if (mine !== gen) return null;
    run.value = (r.run as Run | null) ?? null;
    ai.value = r.ai ?? null;
    unread.value = typeof r.unread_reason === "string" ? r.unread_reason : null;
    leftOut.value = r.left_out ?? null;
    mergePending.value = r.merge_pending === true;
  } catch (e) {
    if (mine !== gen) return null;
    error.value = errorText($t, e);
  }
  // A failed poll keeps the last run, so the loop goes on with what it knew.
  return run.value;
}

async function start() {
  if (busy.value) return;
  busy.value = true;
  error.value = null;
  // A loop still following the previous run's AI part stops here: one loop per document, so polls and "settled" are
  // not doubled.
  const mine = ++gen;
  try {
    await useApi().processDocument(id.value);
  } catch (e) {
    if (mine !== gen) return;
    busy.value = false;
    error.value = errorText($t, e);
    return;
  }
  // The run shown is the previous one: the new run has not ended, whatever the old one says.
  await poll(mine, false);
}

// Polls until the run and the AI part after it end, or about fifteen minutes pass; each poll is a logged read. The
// button comes back as soon as the reading without AI ends; the AI part is followed on. `runEnded`: the run followed
// has already ended (only its AI part is left).
async function poll(mine: number, runEnded: boolean) {
  let runSettled = runEnded;
  let aiFollowed = aiPending(ai.value);
  for (let i = 0; i < POLLS; i++) {
    await new Promise((r) => setTimeout(r, i < POLLS_FAST ? POLL_MS : POLL_SLOW_MS));
    if (mine !== gen) return;
    const r = await load();
    if (mine !== gen) return;
    if (r) error.value = null;
    if (r && finished(r) && !runSettled) {
      runSettled = true;
      busy.value = false;
      emit("settled", r.finished_at ?? null);
    }
    if (aiPending(ai.value)) aiFollowed = true;
    else if (runSettled) {
      // The AI part ended (or never ran): its case run follows its fragment.
      if (aiFollowed) {
        emit("settled", ai.value?.finished_at ?? null);
        aiFollowed = false;
      }
      // Followed on until the case merge stores the reading or says it stored nothing, so a refused merge shows here
      // without a reload.
      if (!mergePending.value) break;
    }
  }
  // A run still going when polling stops keeps the button off (a second start would only be refused); opening the
  // document again follows it anew.
  if (mine === gen && run.value && finished(run.value)) busy.value = false;
}
const finished = (r: Run) => r.state === "done" || r.state === "error";
const aiPending = (a: AiStatus | null) => a?.state === "queued" || a?.state === "running";

// The last run is read once per document, so its result and a poor-copy warning survive a reload. A run still in
// progress (started before the doctor left the tab, or by someone else) is followed again, so the button stays
// disabled and a second reading cannot start over it.
async function init() {
  gen++;
  const mine = gen;
  run.value = null;
  unread.value = null;
  busy.value = false;
  error.value = null;
  const r = await load();
  if (mine !== gen || !r || (finished(r) && !aiPending(ai.value) && !mergePending.value)) return;
  busy.value = !finished(r);
  await poll(mine, finished(r));
}

onMounted(() => void init());
onBeforeUnmount(() => gen++);
// Another user sees their own reading state, and another document its own: what was shown and any running poll
// belong to the previous one.
watch([() => session.me?.user.id, () => props.docId], () => void init());

const btnText = computed(() => (busy.value ? $t("patient-docs-pipe-busy") : run.value ? $t("patient-docs-pipe-rerun") : $t("patient-docs-pipe-run")));
const reasons = computed(() => (run.value?.readability_reasons_cs || []).join("; "));
// The AI line: a red warning whenever a step got no answer, with the reason the alert list gives too (Fluent
// ai-not-read-reason). Pages never read come first; a failed image reading alone says its items need checking.
const aiArgs = computed(() => ({ reason: ai.value?.reason ?? "other", code: ai.value?.code ?? ai.value?.codes[0] ?? "", pages: (ai.value?.unread_pages.length ? ai.value.unread_pages : ai.value?.image_pages ?? []).join(", ") }));
const aiWarn = computed(() => {
  const a = ai.value;
  if (!a || !a.codes.length) return null;
  if (a.state === "failed") return $t("patient-docs-ai-failed", aiArgs.value);
  return $t(a.unread_pages.length ? "patient-docs-ai-partial" : "patient-docs-ai-image", aiArgs.value);
});
const unreadTitle = computed(() => (unread.value === "too_large" ? $t("upload-unread-too-large") : $t("upload-unread-format-unknown")));
</script>

<template>
  <span v-if="unread" class="note"><span class="chip plain st-attention" :title="unreadTitle">{{ $t("upload-unread") }}</span>{{ " " }}<span class="muted">{{ unreadTitle }}</span>{{ " " }}<a :href="useApi().originalUrl(id)" download @click.stop>{{ $t("upload-original") }}</a></span>
  <span v-else class="note"><button class="btn small" :disabled="busy" @click.stop.prevent="start">{{ btnText }}</button>{{ " " }}<span v-if="error" class="fwarn" role="alert">{{ error }}</span><template v-if="run"><span v-if="run.state === 'error'" class="fwarn">{{ $t("patient-docs-pipe-failed", { code: run.error_code || "other" }) }}</span><span v-else-if="run.state !== 'done'" class="muted">{{ $t("patient-docs-pipe-reading") }}<span v-if="run.stage_cs" lang="cs">{{ run.stage_cs }}</span><template v-else>{{ $t("patient-docs-pipe-queued") }}</template>{{ $t("patient-docs-pipe-reading-end") }}</span><template v-else><span :title="reasons"><span lang="cs">{{ run.label_cs }}</span>{{ $t("patient-docs-pipe-readability") }}<span v-if="run.readability_cs" lang="cs">{{ run.readability_cs }}</span><Gap v-else />{{ $t("patient-docs-pipe-verify", { n: run.verify_count ?? 0 }) }}<template v-if="run.lab_points">{{ $t("patient-docs-pipe-labs", { n: run.lab_points }) }}<template v-if="run.lab_unclear != null">{{ run.lab_unclear }}</template><Gap v-else />{{ $t("patient-docs-pipe-labs-end") }}</template><template v-if="run.diff">{{ $t("patient-docs-pipe-diff") }}<template v-if="run.diff.same != null">{{ run.diff.same }}</template><Gap v-else />{{ $t("patient-docs-pipe-diff-same") }}<template v-if="run.diff.verify != null">{{ run.diff.verify }}</template><Gap v-else />{{ $t("patient-docs-pipe-diff-verify") }}<template v-if="run.diff.silent">, <b>{{ $t("patient-docs-pipe-diff-silent", { n: run.diff.silent }) }}</b></template><template v-if="run.diff.missing">, <b>{{ $t("patient-docs-pipe-diff-missing", { n: run.diff.missing }) }}</b></template></template>.</span><template v-if="run.readability_alert_cs">{{ " " }}<span class="fwarn" role="alert" lang="cs">{{ run.readability_alert_cs }}</span></template></template></template><template v-if="ai && ai.state !== 'failed'">{{ " " }}<span v-if="ai.state === 'queued'" class="muted" data-ai="queued">{{ $t("patient-docs-ai-queued") }}</span><span v-else-if="ai.state === 'running'" class="muted" data-ai="running">{{ $t("patient-docs-ai-running") }}</span><span v-else-if="ai.state === 'off'" class="muted" data-ai="off">{{ $t("patient-docs-ai-off") }}</span><b v-else-if="ai.state === 'done'" data-ai="done">{{ $t("patient-docs-ai-done", { n: ai.facts ?? 0 }) }}.</b></template><template v-if="aiWarn">{{ " " }}<span class="fwarn aiwarn" role="alert" data-ai="warn">{{ aiWarn }}</span></template><template v-if="leftOut === 'prepared_case'">{{ " " }}<span class="fwarn" role="alert" data-left-out="prepared_case">{{ $t("patient-docs-left-out-prepared") }}</span></template><template v-else-if="leftOut === 'case_refused' || leftOut === 'case_stale'">{{ " " }}<span class="fwarn" role="alert" :data-left-out="leftOut">{{ $t(leftOut === "case_refused" ? "patient-docs-left-out-refused" : "patient-docs-left-out-stale") }}</span></template></span>
</template>

<style scoped>
/* A document the AI did not read must not look processed: the warning stands on its own line, in bold. */
.aiwarn {
  display: block;
  font-weight: 600;
}
</style>
