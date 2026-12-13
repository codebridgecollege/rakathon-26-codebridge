// View state of the list screens that outlives a visit to another screen: the
// search and filters of the patient list, its page and column widths, the calendar's week, month and picked patient,
// and the task screen's scope. Held in memory only; nothing goes to browser storage.
import { defineStore } from "pinia";
import { ref } from "vue";
import type { FilterColumn, ColumnFilters } from "@codebridge/domain/patient-list";
import { DEFAULT_WEEK, monthOfWeek } from "@codebridge/domain/calendar";

export type TaskScope = "mine" | "all" | "mdt";

export const useListViewStore = defineStore("listView", () => {
  // Patient list (S-1).
  const sortKey = ref<FilterColumn>("submitted");
  const descending = ref(true);
  const q = ref("");
  const filters = ref<ColumnFilters>({});
  const subFrom = ref("");
  const subTo = ref("");
  const page = ref(0);
  const showAll = ref(false);
  // Column widths in px after the first resize; null keeps the browser's automatic layout.
  const colWidths = ref<number[] | null>(null);

  // The MDT teams the patient list and the calendar show; empty for all.
  const teamFilter = ref<string[]>([]);

  // Calendar (S-2).
  const calView = ref<"week" | "list">("week");
  const week = ref(DEFAULT_WEEK);
  const miniMonth = ref(monthOfWeek(DEFAULT_WEEK));
  const fullDay = ref(false);
  // The patient picked for booking ("Naplánovat"), and the patient whose card is open.
  const schedPick = ref<string | null>(null);
  const calPop = ref<string | null>(null);

  // Tasks (S-6).
  const taskScope = ref<TaskScope>("mine");
  const doneOpen = ref(false);

  return { sortKey, descending, teamFilter, calView, q, filters, subFrom, subTo, page, showAll, colWidths, week, miniMonth, fullDay, schedPick, calPop, taskScope, doneOpen };
});
