<script setup lang="ts">
import { ref } from "vue";
const policy = ref<HTMLDialogElement | null>(null);
const email = "juraj.oravec.josefson@gmail.com";
</script>

<template>
  <footer class="demo-footer">
    <div class="footer-inner">
      <button type="button" class="linkbtn" aria-haspopup="dialog" @click="policy?.showModal()">{{ $t("footer-data") }}</button>
      <span>{{ $t("footer-help") }} <a :href="'mailto:' + email">{{ email }}</a></span>
    </div>
    <dialog ref="policy" aria-labelledby="data-title">
      <h2 id="data-title">{{ $t("footer-data") }}</h2>
      <p><strong>{{ $t("footer-demo") }}</strong></p>
      <p>{{ $t("footer-processing") }}</p>
      <p>{{ $t("footer-support") }}</p>
      <a :href="'mailto:' + email">{{ email }}</a>
      <form method="dialog"><button class="btn primary" autofocus>{{ $t("footer-close") }}</button></form>
    </dialog>
  </footer>
</template>

<style scoped>
.demo-footer { background: var(--surface); border-top: 1px solid var(--line); font-size: 13px; }
.footer-inner { max-width: 1400px; margin: auto; padding: 16px clamp(16px, 3vw, 32px) max(16px, env(safe-area-inset-bottom)); display: flex; align-items: center; justify-content: space-between; gap: 8px 24px; flex-wrap: wrap; }
a { color: var(--accent-ink); overflow-wrap: anywhere; text-underline-offset: 3px; }
dialog { width: min(480px, 90vw); padding: 24px; background: var(--surface); color: var(--fg); border: 1px solid var(--line-strong); font-size: 15px; }
dialog::backdrop { background: rgb(10 40 52 / 36%); }
h2 { margin: 0; font-size: 21px; }
form { margin-top: 20px; text-align: right; }
@media print { .demo-footer { display: none; } }
</style>
