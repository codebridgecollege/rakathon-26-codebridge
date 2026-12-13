<script setup lang="ts">
import { defineAsyncComponent, ref } from "vue";
const DataNotice = defineAsyncComponent(() => import("./DataNotice.vue"));
const opened = ref(false);
const email = "juraj.oravec.josefson@gmail.com";
</script>

<template>
  <footer class="demo-footer">
    <div class="footer-inner">
      <button type="button" class="linkbtn" aria-haspopup="dialog" @click="opened = true">{{ $t("footer-data") }}</button>
      <span>{{ $t("footer-help") }} <a :href="'mailto:' + email">{{ email }}</a></span>
    </div>
    <DataNotice v-if="opened" :email="email" @close="opened = false" />
  </footer>
</template>

<style scoped>
.demo-footer { background: var(--surface); border-top: 1px solid var(--line); font-size: 13px; }
.footer-inner { max-width: 1400px; margin: auto; padding: 16px clamp(16px, 3vw, 32px) max(16px, env(safe-area-inset-bottom)); display: flex; align-items: center; justify-content: space-between; gap: 8px 24px; flex-wrap: wrap; }
a { color: var(--accent-ink); overflow-wrap: anywhere; text-underline-offset: 3px; }
@media print { .demo-footer { display: none; } }
</style>
