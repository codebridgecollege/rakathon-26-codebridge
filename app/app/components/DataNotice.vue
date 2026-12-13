<script setup lang="ts">
import { onMounted, ref } from "vue";
defineProps<{ email: string }>();
const emit = defineEmits<{ close: [] }>();
const policy = ref<HTMLDialogElement | null>(null);
onMounted(() => policy.value?.showModal());
</script>

<template>
  <dialog @close="emit('close')" ref="policy" aria-labelledby="data-title">
    <h2 id="data-title">{{ $t("footer-data") }}</h2>
    <p><strong>{{ $t("footer-demo") }}</strong></p>
    <p>{{ $t("footer-processing") }}</p>
    <p>{{ $t("footer-support") }}</p>
    <a :href="'mailto:' + email">{{ email }}</a>
    <form method="dialog"><button class="btn primary" autofocus>{{ $t("footer-close") }}</button></form>
  </dialog>
</template>

<style scoped>
a { color: var(--accent-ink); overflow-wrap: anywhere; text-underline-offset: 3px; }
dialog { width: min(480px, 90vw); padding: 24px; background: var(--surface); color: var(--fg); border: 1px solid var(--line-strong); font-size: 15px; }
dialog::backdrop { background: rgb(10 40 52 / 36%); }
h2 { margin: 0; font-size: 21px; }
form { margin-top: 20px; text-align: right; }
</style>
