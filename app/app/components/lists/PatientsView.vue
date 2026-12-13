<script setup lang="ts">
// Screen S-1, Databáze pacientů: search, the submitted-date range, Excel-style column
// filters, column resize, pages of 20, booking from the list and opening a case. Same markup and classes as the old
// page, so the copied CSS styles it unchanged.
import { useTeamRows } from "../../composables/useTeamRows";
import { teamColor } from "../../lib/teamColor";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { useFluent } from "fluent-vue";
import type { PatientRow } from "@codebridge/api-client";
import {
  FILTER_COLUMNS,
  PAGE_SIZE,
  activeFilterCount,
  ageOf,
  columnValue,
  columnValues,
  filterPatients,
  pageRange,
  toggleFilterAll,
  toggleFilterValue,
  type FilterColumn,
} from "@codebridge/domain/patient-list";
import { DEMO_TODAY } from "@codebridge/domain/calendar";
import { surnameFirst } from "@codebridge/domain/names";
import { STATUS_CLASS, caseRoute } from "../../lib/lists";
import { useListText } from "../../composables/useListText";
import { useCurrentUser } from "../../composables/useCurrentUser";
import { useSessionStore } from "../../stores/session";
import { useStaffStore } from "../../stores/staff";
import { usePatientsStore } from "../../stores/patients";
import { useListViewStore } from "../../stores/listView";
import ColumnFilter from "./ColumnFilter.vue";

const emit = defineEmits<{ openNewPatient: [] }>();
const { $t } = useFluent();
const { showsSyntheticTag, isAdmin } = useCurrentUser();
const session = useSessionStore();
// The viewer's MDT teams name the list, or the org's one MDT where it has no teams; an administrator of a hospital with
// neither is asked to set one up.
const staffStore = useStaffStore();
const teams = computed(() => staffStore.directory?.teams ?? []);
const mdtName = computed(() => teams.value.filter((t) => t.members.includes(session.me?.user.id ?? "")).map((t) => t.name).join(", ") || (teams.value.length ? null : session.me?.mdt?.name) || null);
const setupMissing = computed(() => isAdmin.value && !teams.value.length && !session.me?.mdt?.name);
const router = useRouter();
const patients = usePatientsStore();
const v = useListViewStore();
const text = useListText();

// The open filter popover; it closes on a click outside it and on Escape.
const colOpen = ref<FilterColumn | null>(null);

const titles = computed<Record<FilterColumn, string>>(() => ({
  age: $t("patients-col-age"),
  team: $t("lists-team-filter"),
  diagnosis: $t("patients-col-diagnosis") + " (" + $t("patients-icd") + ")",
  submitted: $t("patients-col-submitted"),
  owner: $t("patients-col-owner"),
  dept: $t("patients-col-dept"),
  slot: $t("patients-col-slot"),
  status: $t("patients-col-status"),
}));

function valueLabel(key: FilterColumn, code: string): string {
  if (!code && key === "diagnosis") return $t("patients-no-icd");
  if (key === "team") return teamName(code) || "-";
  if (key === "submitted" && code) return text.date(code);
  if (!code && key !== "slot") return "-";
  if (key === "slot") return code ? text.dayYear(code) : $t("lists-slot-none");
  if (key === "status") return text.statusLabel(code);
  return code;
}
// Each column's choices over all rows, ordered by what the user reads.
const collator = new Intl.Collator("cs", { numeric: true, sensitivity: "base" });
const choices = computed(() =>
  Object.fromEntries(
    FILTER_COLUMNS.map((k) => [
      k,
      columnValues(k, teamRows.value)
        .map((code) => ({ code, label: valueLabel(k, code) }))
        .sort((a, b) => k === "slot" || k === "submitted" ? a.code.localeCompare(b.code) : collator.compare(a.label, b.label)),
    ]),
  ) as Record<FilterColumn, { code: string; label: string }[]>,
);

// Keep the menu reachable even when only one team is selected.
const showTeam = computed(() => teams.value.length > 0);
const hasCodes = computed(() => teamRows.value.some(row => !!columnValue("diagnosis", row)));
const columns = computed(() => FILTER_COLUMNS.filter(k => k !== "team" || showTeam.value));
const teamName = (id: string | null) => teams.value.find((t) => t.id === id)?.name ?? "";
// Saved widths are per column, so they no longer fit when the column comes or goes.
watch(showTeam, () => {
  v.colWidths = null;
});
const teamRows = useTeamRows();
function sortValue(k: FilterColumn, row: PatientRow) {
  if (k === "age") return age(row)?.n ?? "";
  const code = columnValue(k, row);
  if (!code) return "";
  if (k === "slot") return code + " " + row.slot!.time;
  return k === "team" || k === "status" ? valueLabel(k, code) : code;
}
const filtered = computed(() => {
  const rows = filterPatients(teamRows.value, { q: v.q, filters: v.filters, from: v.subFrom, to: v.subTo });
  const direction = v.descending ? -1 : 1;
  return rows.sort((a, b) => {
    const x = sortValue(v.sortKey, a);
    const y = sortValue(v.sortKey, b);
    if (!x || !y) return Number(!x) - Number(!y);
    return direction * collator.compare(x, y);
  });
});
function sortBy(k: FilterColumn, descending: boolean) {
  v.sortKey = k;
  v.descending = descending;
  v.page = 0;
  colOpen.value = null;
}
watch(() => [v.q, v.filters, v.teamFilter], () => { v.page = 0; }, { deep: true });
const range = computed(() => pageRange(filtered.value.length, v.page, v.showAll));
const shown = computed(() => filtered.value.slice(range.value.start, range.value.end));
const active = computed(() => activeFilterCount(v.filters) + Number(!!v.q) + Number(!!v.subFrom) + Number(!!v.subTo));

function onFilterAll(k: FilterColumn, checked: boolean) {
  v.filters = toggleFilterAll(v.filters, k, checked);
}
function onFilterValue(k: FilterColumn, code: string, checked: boolean) {
  v.filters = toggleFilterValue(v.filters, k, choices.value[k].map(item => item.code), code, checked);
}
function clearFilters() {
  v.filters = {};
  v.q = v.subFrom = v.subTo = "";
  v.page = 0;
}
function setPage(n: number) {
  v.page = n;
}
function onDate(which: "from" | "to", ev: Event) {
  const val = (ev.target as HTMLInputElement).value;
  if (which === "from") v.subFrom = val;
  else v.subTo = val;
  v.page = 0;
}

// A drag of a column edge must not count as a click on the header or a row.
let resizedAt = 0;
const justResized = () => Date.now() - resizedAt < 300;

function open(p: PatientRow) {
  if (justResized()) return;
  void router.push(caseRoute(p.file));
}
function book(p: PatientRow) {
  // "Naplánovat" picks the patient and opens the calendar to choose a slot.
  v.schedPick = p.file;
  v.calPop = null;
  void router.push("/calendar");
}
function toggleCol(k: FilterColumn) {
  if (justResized()) return;
  colOpen.value = colOpen.value === k ? null : k;
}

// Column resize: the first drag freezes the current widths, then only the dragged column changes. The widths last for
// the session (list view store).
const table = ref<HTMLTableElement | null>(null);
function onResizeStart(e: PointerEvent) {
  const h = (e.target as HTMLElement).closest(".colrs");
  if (!h || !table.value) return;
  e.preventDefault();
  e.stopPropagation();
  const ths = [...table.value.querySelectorAll("thead th")];
  if (!v.colWidths) v.colWidths = ths.map((th) => Math.round(th.getBoundingClientRect().width));
  const i = ths.indexOf(h.closest("th")!);
  const x0 = e.clientX;
  const w0 = v.colWidths[i]!;
  h.classList.add("on");
  const move = (ev: PointerEvent) => {
    const next = [...v.colWidths!];
    next[i] = Math.max(48, w0 + ev.clientX - x0);
    v.colWidths = next;
  };
  const up = () => {
    h.classList.remove("on");
    resizedAt = Date.now();
    document.removeEventListener("pointermove", move);
    document.removeEventListener("pointerup", up);
  };
  document.addEventListener("pointermove", move);
  document.addEventListener("pointerup", up);
}
const tableStyle = computed(() => (v.colWidths ? { tableLayout: "fixed" as const, width: `${v.colWidths.reduce((a, b) => a + b, 0)}px` } : undefined));

// A click outside an open filter only closes it: it does not also open a patient or book one.
function onDocClick(e: MouseEvent) {
  if (colOpen.value && !(e.target as HTMLElement).closest?.(".fpop,[data-colopen]")) {
    colOpen.value = null;
    e.stopPropagation();
    e.preventDefault();
  }
}
function onKey(e: KeyboardEvent) {
  if (e.key === "Escape" && colOpen.value) colOpen.value = null;
}
onMounted(() => {
  document.addEventListener("click", onDocClick, true);
  document.addEventListener("keydown", onKey);
});
onBeforeUnmount(() => {
  document.removeEventListener("click", onDocClick, true);
  document.removeEventListener("keydown", onKey);
});

const age = (p: PatientRow) => ageOf(p, DEMO_TODAY);
</script>

<template>
  <div class="page">
    <div v-if="setupMissing" class="question" role="status"><span>{{ $t("patients-setup-missing") }}</span> <router-link to="/admin">{{ $t("patients-setup-open") }}</router-link></div>
    <div class="pagehead">
      <div><h1>{{ $t("patients-title") }}</h1><div class="muted small">{{ mdtName ? $t("patients-subtitle-named", { name: mdtName }) : $t("patients-subtitle-unnamed") }}</div></div>
      <button class="btn primary" @click="emit('openNewPatient')">{{ $t("patients-new") }}</button>
    </div>
    <div class="toolbar">
      <div style="display:flex;align-items:center;position:relative;flex:1 1 220px;max-width:340px">
        <svg style="position:absolute;left:10px;pointer-events:none" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="M15 15l6 6"/></svg>
        <input class="search" style="padding-left:34px;min-width:0" id="q" v-model="v.q" :placeholder="$t('patients-search-placeholder')" :aria-label="$t('patients-search-label')">
      </div>
      <label class="small muted row" style="gap:6px">{{ $t("patients-submitted-from") }} <input id="subfrom" class="input" type="date" :value="v.subFrom" style="width:auto" @change="onDate('from', $event)"></label>
      <label class="small muted row" style="gap:6px">{{ $t("patients-submitted-to") }} <input id="subto" class="input" type="date" :value="v.subTo" style="width:auto" @change="onDate('to', $event)"></label>
      <span class="muted small">{{ $t("patients-count", { shown: filtered.length, total: patients.rows.length }) }}</span>
      <button v-if="active" class="linkbtn small" @click="clearFilters">{{ $t("patients-clear-filters", { n: active }) }}</button>
    </div>
    <div class="card" style="padding:0">
      <div class="scroll" :style="{ minHeight: `${colOpen ? 360 : 0}px` }">
        <table ref="table" class="tbl dense rsz" :style="tableStyle" @pointerdown.capture="onResizeStart">
          <colgroup v-if="v.colWidths"><col v-for="(w, i) in v.colWidths" :key="i" :style="{ width: `${w}px` }"></colgroup>
          <thead>
            <tr>
              <th v-for="label in ['patients-col-id', 'patients-col-patient', 'patients-col-rc']" :key="label">
                {{ $t(label) }}<span class="colrs" aria-hidden="true" :title="$t('patients-column-resize')" />
              </th>
              <template v-for="k in columns" :key="k">
                <th v-if="k === 'diagnosis' && !hasCodes && !v.filters.diagnosis">
                  {{ $t("patients-col-diagnosis") }}<span class="colrs" aria-hidden="true" :title="$t('patients-column-resize')" />
                </th>
                <ColumnFilter v-else
                  :sort="v.sortKey === k ? (v.descending ? 'descending' : 'ascending') : 'none'"
                  :align-end="k === 'submitted' || k === 'status'"
                  @sort="sortBy(k, $event)"
                  :title="titles[k]"
                  :open="colOpen === k"
                  :selected="v.filters[k] ?? null"
                  :values="choices[k]"
                  :resizable="true"
                  @toggle="toggleCol(k)"
                  @close="colOpen = null"
                  @all="onFilterAll(k, $event)"
                  @value="(code, checked) => onFilterValue(k, code, checked)"
                />
              </template>
            </tr>
          </thead>
          <tbody>
            <tr v-for="p in shown" :key="p.file" class="click" :class="{ closed: p.status === 'closed' }" @click="open(p)">
              <td class="id nw">{{ p.id }}</td>
              <td>
                <b>{{ surnameFirst(p) }}</b>
                <template v-if="p.warn">{{ " " }}<span class="tag ocr">{{ $t("patients-verify-identity") }}</span></template>
                <template v-if="p.synthetic && showsSyntheticTag">{{ " " }}<span class="chip plain k-unclear syntag" :title="$t('patients-synthetic-tooltip')">{{ $t("patients-synthetic") }}</span></template>
              </td>
              <td class="num" :class="{ muted: !p.rc }" :title="p.rc ? '' : $t('patients-rc-missing')">{{ p.rc || "-" }}</td>
              <td class="num" :class="{ muted: !age(p) }" :title="age(p)?.computed ? $t('patients-age-computed') : undefined">{{ age(p)?.n ?? "-" }}</td>
              <td v-if="showTeam"><span v-if="p.teamId" class="teamdot" :style="{ '--team': teamColor(teams, p.teamId) }" />{{ teamName(p.teamId) }}</td>
              <td><b style="font-weight:600">{{ p.diagnosis ?? "" }}</b></td>
              <td>{{ p.owner }}</td>
              <td><template v-if="p.dept">{{ p.dept }}</template><span v-else class="gapq" :title="$t('lists-gap-not-stated')">-</span></td>
              <td class="num nw">
                <template v-if="p.slot">{{ text.slotText(p.slot) }}</template>
                <button v-else class="linkbtn" @click.stop="book(p)">{{ $t("patients-book") }}</button>
              </td>
              <td><span class="chip" :class="STATUS_CLASS[p.status]">{{ text.statusLabel(p.status) }}</span></td>
              <td class="num nw">{{ text.date(p.submitted) }}</td>
            </tr>
            <tr v-if="!shown.length"><td colspan="13" class="muted">{{ $t(patients.rows.length ? "patients-none" : "patients-empty") }}</td></tr>
          </tbody>
        </table>
      </div>
      <div class="row spread" style="padding:10px 14px;border-top:1px solid var(--line)">
        <span class="muted small">{{ v.showAll ? $t("patients-shown-all", { n: filtered.length }) : $t("patients-shown-range", { from: filtered.length ? range.start + 1 : 0, to: range.end, total: filtered.length }) }}</span>
        <span class="row">
          <button v-if="v.showAll" class="btn small" @click="v.showAll = false; v.page = 0">{{ $t("patients-paged") }}</button>
          <template v-else>
            <button class="btn small" :disabled="!range.page" @click="setPage(range.page - 1)">{{ $t("patients-page-prev") }}</button>
            <button v-for="i in range.pages" :key="i" class="btn small" :class="{ primary: i - 1 === range.page }" :aria-current="i - 1 === range.page ? 'page' : undefined" @click="setPage(i - 1)">{{ i }}</button>
            <button class="btn small" :disabled="range.page >= range.pages - 1" @click="setPage(range.page + 1)">{{ $t("patients-page-next") }}</button>
            <button v-if="filtered.length > PAGE_SIZE" class="btn small" @click="v.showAll = true">{{ $t("patients-show-all", { n: filtered.length - shown.length }) }}</button>
          </template>
        </span>
      </div>
    </div>
  </div>
</template>
