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
import CaseUploads from "../uploads/CaseUploads.vue";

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
</script>

<template>
  <div class="scrim" @click="overlay.close()" />
  <div class="modal" role="dialog" aria-modal="true" :aria-label="$t('patient-upload-title')">
    <div class="row spread"><h2>{{ $t("patient-upload-heading", { id: p?.id ?? "" }) }}</h2><button class="btn small" @click="overlay.close()">{{ $t("patient-close") }}</button></div>
    <CaseUploads v-if="p" :case-ref="{ file: p.file, id: p.id }" :locked="!canUpload" phone-target="documents" />
  </div>
</template>
