// Where a finished "Nový pacient" goes by default: the new patient at its route (/patient/<case number>) or the patient list. The patient screens may replace it with useNewPatient().setNavigation().
import type { Router } from "vue-router";
import type { IntakeNavigation } from "../stores/intake";
import { caseNumber } from "./lists";

export function defaultIntakeNavigation(router: Router): IntakeNavigation {
  return {
    openPatient: (file) => void router.push(`/patient/${encodeURIComponent(caseNumber(file))}`),
    // By path: the list has its own page (pages/patients.vue), which a push by the "view" route's name would skip.
    showList: () => void router.push("/patients"),
  };
}
