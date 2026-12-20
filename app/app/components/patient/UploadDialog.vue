<script setup lang="ts">
// "+ Nahrát dokument" in the documents tab: the case's real upload list (CaseUploads, the same as in "Projednání na
// MDT", with "Nahrát z telefonu"), for a user who may add documents to an open, unapproved case. Each file's chip says
// what the server kept of it; the dialog never claims an upload or a reading that did not happen (user decision
// 2026-12-13).
import { computed } from "vue";
import { useFluent } from "fluent-vue";
import { usePatientsStore } from "../../stores/patients";
import { useWorkflowStore } from "../../stores/workflow";
import { useSessionStore } from "../../stores/session";
import { useOverlayStore } from "../../stores/overlay";
import { useUploadsStore } from "../../stores/uploads";
import { useCasesStore } from "../../stores/cases";
import CaseUploads from "../uploads/CaseUploads.vue";
import DocPipeline from "./DocPipeline.vue";

const props = defineProps<{ o: { kind: "upload"; file: string } }>();
const { $t } = useFluent();
const overlay = useOverlayStore();
const session = useSessionStore();
const p = computed(() => usePatientsStore().byFile(props.o.file));
const canUpload = computed(() => {
  const role = session.me?.user.role;
  const proto = (p.value ? useWorkflowStore().cases[p.value.id]?.protocol : undefined) as { state?: string } | undefined;
  return (role === "doctor" || role === "coordinator") && p.value?.status !== "closed" && proto?.state !== "approved";
});
// Each stored file shows its reading and the AI's result here too, with "Přečíst znovu", as in "Projednání na MDT":
// otherwise the list says "zpracováno" for a document the AI did not read, with no way to see why or to read it again.
const pipelineOn = computed(() => session.me?.features?.pipeline === true);
// A case on prepared data takes no new document into its overview: said before the upload, not only after.
const prepared = computed(() => useCasesStore().runsOnPrepared(props.o.file));
function onSettled(since: string | null) {
  if (!p.value) return;
  void useUploadsStore().load({ file: p.value.file, id: p.value.id }, true);
  void useCasesStore().refreshCase(p.value, since);
}
</script>

<template>
  <div class="scrim" @click="overlay.close()" />
  <div class="modal" role="dialog" aria-modal="true" :aria-label="$t('patient-upload-title')">
    <div class="row spread"><h2>{{ $t("patient-upload-heading", { id: p?.id ?? "" }) }}</h2><button class="btn small" @click="overlay.close()">{{ $t("patient-close") }}</button></div>
    <p v-if="prepared" class="fwarn small" role="note">{{ $t("patient-docs-prepared-case") }}</p>
    <CaseUploads v-if="p" :case-ref="{ file: p.file, id: p.id }" :locked="!canUpload" phone-target="documents">
      <template #pipeline="{ doc }">
        <div v-if="pipelineOn && doc?.content_stored && !doc.unread_reason && canUpload && doc.state !== 'prepared'" style="flex-basis:100%"><DocPipeline :doc-id="doc.id" @settled="onSettled" /></div>
      </template>
    </CaseUploads>
  </div>
</template>
