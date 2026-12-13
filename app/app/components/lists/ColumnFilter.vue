<script setup lang="ts">
// One filterable column header with its Excel-style value list. The values are codes; the
// parent gives each its label and the order they are shown in.
import { computed, nextTick, ref, watch } from "vue";
import { useFluent } from "fluent-vue";

const props = defineProps<{
  title: string;
  sort?: "ascending" | "descending" | "none";
  alignEnd?: boolean;
  open: boolean;
  // null: every value passes; a list: only these pass.
  selected: string[] | null;
  values: { code: string; label: string }[];
  resizable: boolean;
}>();
const emit = defineEmits<{ sort: [descending: boolean]; toggle: []; close: []; all: [checked: boolean]; value: [code: string, checked: boolean] }>();
const { $t } = useFluent();
const search = ref("");
watch(() => props.open, () => { search.value = ""; });
const visible = computed(() => props.values.filter(item =>
  item.label.toLowerCase().includes(search.value.trim().toLowerCase())));
const isOn = (code: string) => !props.selected || props.selected.includes(code);
const dialogLabel = computed(() => $t("patients-filter-dialog", { column: props.title }));

// When the popover closes while focus is in it ("Hotovo", Escape), focus goes back to its header button instead of
// being lost with the removed popover.
const btn = ref<HTMLButtonElement | null>(null);
const pop = ref<HTMLElement | null>(null);
watch(
  () => props.open,
  (o, was) => {
    if (o || !was || !pop.value?.contains(document.activeElement)) return;
    void nextTick(() => btn.value?.focus());
  },
  { flush: "pre" },
);
</script>

<template>
  <th class="th-wrap" :aria-sort="sort">
    <button ref="btn" class="th-f" :class="{ on: !!selected }" data-colopen="1" :aria-expanded="open" aria-haspopup="dialog" @click="emit('toggle')">
      {{ title }}<span class="fi" aria-hidden="true">{{ sort === "ascending" ? "↑" : sort === "descending" ? "↓" : "▼" }}</span>
    </button>
    <div v-if="open" ref="pop" class="fpop" :style="alignEnd ? { right: '0' } : { left: '0' }" role="dialog" :aria-label="dialogLabel">
      <div v-if="sort" class="sort-actions">
        <button type="button" class="btn small" :aria-pressed="sort === 'ascending'" @click="emit('sort', false)">↑ {{ $t("patients-sort-asc") }}</button>
        <button type="button" class="btn small" :aria-pressed="sort === 'descending'" @click="emit('sort', true)">↓ {{ $t("patients-sort-desc") }}</button>
      </div>
      <input v-if="values.length > 8" v-model="search" type="search" class="input" :aria-label="$t('patients-filter-search')" :placeholder="$t('patients-filter-search')">
      <label><input type="checkbox" :checked="!selected" @change="emit('all', ($event.target as HTMLInputElement).checked)"> <b>{{ $t("patients-filter-all") }}</b></label>
      <div class="options">
      <label v-for="v in visible" :key="v.code">
        <input type="checkbox" :value="v.code" :checked="isOn(v.code)" @change="emit('value', v.code, ($event.target as HTMLInputElement).checked)"> {{ v.label }}
      </label>
      </div>
      <div class="row" style="justify-content:flex-end;margin-top:6px"><button class="btn small" @click="emit('close')">{{ $t("patients-filter-done") }}</button></div>
    </div>
    <span v-if="resizable" class="colrs" aria-hidden="true" :title="$t('patients-column-resize')" />
  </th>
</template>

<style scoped>
.fpop { width: min(310px, 85vw); grid-template-columns: minmax(0, 1fr); }
.sort-actions { display: flex; gap: 6px; }
.sort-actions button { flex: 1; }
.sort-actions [aria-pressed="true"] { color: var(--surface); background: var(--fg); }
.options { max-height: 145px; overflow: auto; }
.options label { white-space: normal; overflow-wrap: anywhere; padding: 3px 0; }
</style>
