// Typed calls for the API routes the page uses (api/src/routes), one function per route. Replies are typed from
// @codebridge/domain/wire where the shape is shared; bodies and replies of screens not ported yet are kept loose
// (Record<string, unknown>) and get their types when their screen is ported. Paths escape every parameter.
import type {
  CaseDocuments,
  CreatedCase,
  CreatedUploadSession,
  DemoPicker,
  DocumentPipeline,
  EarlierFact,
  Extraction,
  FhirReferral,
  IntakeCompleted,
  IntakeStatus,
  UploadDoc,
  WithdrawReason,
  UploadSession,
  UploadSessionPoll,
  UploadTarget,
  Health,
  Me,
  NisLink,
  NisRecord,
  NisSearch,
  NisStatus,
  PatientList,
  StaffDirectory,
  TaskList,
  Workflow,
  WriteReply,
} from "@codebridge/domain/wire";
import type { Status } from "@codebridge/domain/status";
import type { Step } from "@codebridge/domain/protocol";
import { ApiError, createTransport, type ClientOptions, type RequestOptions, type Transport } from "./core";

export type { RoleSwitchEntry, Team } from "@codebridge/domain/wire";
export { ApiError, CLIENT_ERROR_IDS, createTransport } from "./core";
export type { ClientErrorCode, ClientOptions, RequestOptions, Transport } from "./core";
export type * from "@codebridge/domain/wire";

const enc = (v: string | number) => encodeURIComponent(String(v));
type Loose = Record<string, unknown>;

// The prognosis search's shapes, as loose as the tab reads them: the rows are model extractions the tab shows field by
// field (PgRow in @codebridge/domain/prognosis).
export type PrognosisModel = { id: string; label?: string; error?: string | null; warnings?: string[] } & Loose;
export type PrognosisConfig = { configured?: boolean; error?: string | null; models?: PrognosisModel[] } & Loose;
export type PrognosisProfile = { available?: boolean; reason?: string | null; facts?: unknown[]; warnings?: string[] } & Loose;
export type PrognosisResult = {
  rows?: Loose[];
  models?: PrognosisModel[];
  profile?: PrognosisProfile;
  searched_at?: string;
  cache_hit?: boolean;
  warnings?: string[];
} & Loose;
export type SavedPrognosis = { patient_id?: string; scheduled_date?: string; result?: PrognosisResult } & Loose;
// The latest search job of a case on the Worker: the search outlives a browser request, so the tab starts it and polls.
export type PrognosisRun = { id: string; state: "queued" | "running" | "done" | "error"; phase: string | null; error_code: string | null; message_cs: string | null; updated_at: string };

// Catalog IDs (i18n/cs/patient.ftl) of the errors the prognosis calls raise themselves (the
// routes live on the local prognosis server, so a host without them says so, and a search
// past its time limit is not restarted on its own.
export const PROGNOSIS_ERROR_IDS = {
  no_api: "patient-pg-error-no-server",
  timeout: "patient-pg-error-timeout",
  fallback: "patient-pg-error-request-failed",
} as const;
// The search runs model calls with web search and may take minutes; the config and the profile are quick reads.
export const PROGNOSIS_TIMEOUTS = { get: 45000, search: 330000 } as const;

// A server's Czech message passes through; the client's own errors get the prognosis wording instead of the general
// one. A lost connection keeps the general message, which already says what happened.
async function prognosisCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    // The Worker answers an unknown address with a JSON 404; for the prognosis routes that means the search is not on this
    // host, which the tab says in its own words instead of "Neznámá adresa API".
    if (e instanceof ApiError && e.status === 404 && e.code === "not_found") throw new ApiError(e.code, e.status, null, PROGNOSIS_ERROR_IDS.no_api, e.current, e.fields);
    if (!(e instanceof ApiError) || e.message_cs) throw e;
    const id =
      e.code === "no_api" ? PROGNOSIS_ERROR_IDS.no_api : e.code === "timeout" ? PROGNOSIS_ERROR_IDS.timeout : e.code === "network" ? e.message_id : PROGNOSIS_ERROR_IDS.fallback;
    throw new ApiError(e.code, e.status, null, id, e.current, e.fields);
  }
}

export type ApiClient = ReturnType<typeof createApiClient>;

// POST /cases from the referral form. The override confirms a second record for a birth number already in the database;
// it holds only for the number it was given.
export type TeamBody = { name: string; weekday: number | null; time: string | null };
export type NewCaseBody = {
  team_id?: string | null;
  first_name: string;
  last_name: string;
  birth_number: string;
  consent: boolean;
  question?: string;
  owner?: string;
  dept?: string;
  intake?: boolean;
  referral_sha256?: string;
  duplicate_override?: { birth_number: string; reason?: string };
};

export function createApiClient(opts: ClientOptions = {}) {
  const t: Transport = createTransport(opts);
  const w = <T = Loose>(method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown, o?: RequestOptions) =>
    t.write<WriteReply<T>>(method, path, body, o);

  return {
    transport: t,
    setUser(id: string | null) {
      t.userId = id;
    },
    setActingAs(who: string | null) {
      t.actingAs = who;
    },
    get userId() {
      return t.userId;
    },
    get epoch() {
      return t.epoch;
    },
    newKey: () => t.newKey(),

    // ---------- reads ----------
    // Short timeout: on a host without the API the page must not wait long to find out.
    async health(o: RequestOptions = { timeout: 1500 }) {
      const h = await t.get<Health>("/health", o);
      if (h.demo?.data_epoch != null) t.epoch = h.demo.data_epoch;
      return h;
    },
    // retryAfterLogin false: the session-expired dialog's check whether the login is back, which must not wait for itself.
    async me(o: RequestOptions = {}) {
      // Without X-Acting-As: this answer is what the tab then shows.
      const who = await t.get<Me>("/me", { ...o, sendIdentity: false });
      // The epoch of the org the request acts in; writes send it back (see workflow()).
      if (who.data_epoch != null) t.epoch = who.data_epoch;
      return who;
    },
    // OIDC mode: the login session moves to another org of the person, or acts as another demo account of a demo org
    // ("Přepnout roli"); both answer with a new session cookie and the page reloads what it shows. A 401 fails at once:
    // the app waits for these two before it sends again what the old session ID got refused.
    switchOrg: (orgId: string) => t.write<{ ok: true }>("POST", "/session/org", { org_id: orgId }, { retryAfterLogin: false }),
    switchRole: (membershipId: string) => t.write<{ ok: true }>("POST", "/session/role", { membership_id: membershipId }, { retryAfterLogin: false }),
    // The demo picker's entries, grouped by org (404 unless the server runs in demo mode).
    demoMemberships: () => t.get<DemoPicker>("/demo/memberships"),
    staff: () => t.get<StaffDirectory>("/staff"),
    patients: (q: { q?: string; status?: string; dept?: string; from?: string; to?: string; page?: number; page_size?: number } = {}) =>
      t.get<PatientList>("/patients", { query: q }),
    tasks: (scope: "all" | "mine" = "all") => t.get<TaskList>("/tasks", { query: { scope } }),
    async workflow() {
      const wf = await t.get<Workflow>("/workflow");
      if (wf.data_epoch != null) t.epoch = wf.data_epoch;
      return wf;
    },
    calendar: (q: Loose = {}) => t.get<Loose>("/calendar", { query: q as RequestOptions["query"] }),
    // Opening a case is an audited access on the server ("case.open"); viaLink marks an open from a shared link.
    caseHeader: (caseId: string, viaLink = false) => t.get<Loose>(`/cases/${enc(caseId)}`, { query: viaLink ? { via: "link" } : undefined }),
    // One request per case load; the server writes a "case.data" access-log row, so it is never prefetched.
    extraction: (caseId: string) => t.get<Extraction>(`/cases/${enc(caseId)}/extraction`, { timeout: 20000 }),
    // The value an earlier run gave a fact a doctor confirmed (also a "case.data" access-log row); asked only when the
    // current run gives that fact another value.
    earlierFact: (caseId: string, runId: string, factId: string) => t.get<EarlierFact>(`/cases/${enc(caseId)}/runs/${enc(runId)}/facts/${enc(factId)}`),
    decisions: (caseId: string) => t.get<Loose>(`/cases/${enc(caseId)}/decisions`),
    history: (caseId: string) => t.get<Loose>(`/cases/${enc(caseId)}/history`),
    guidance: (caseId: string) => t.get<Loose>(`/cases/${enc(caseId)}/guidance`),
    // The saved study searches of a case, for every day; the server writes a "prognosis.view" access-log row.
    prognosis: (caseId: string) => t.get<{ saved: SavedPrognosis[]; run?: PrognosisRun | null }>(`/cases/${enc(caseId)}/prognosis`),
    // The local prognosis server's routes (prognosis/serve.py). The Worker has none of them, so there they fail and the
    // tab shows the saved search only.
    prognosisConfig: () => prognosisCall(() => t.get<PrognosisConfig>("/prognosis/config", { timeout: PROGNOSIS_TIMEOUTS.get })),
    prognosisProfile: (q: { patient_id: string; scheduled_date?: string }) =>
      prognosisCall(() => t.get<{ profile?: PrognosisProfile } & Loose>("/prognosis/profile", { query: q, timeout: PROGNOSIS_TIMEOUTS.get })),
    // One search per click; refresh asks the server not to answer from its cache.
    // The Worker answers with the job (the result then arrives through prognosis()); the local server with the result.
    prognosisSearch: (body: { patient_id: string; scheduled_date?: string; refresh: boolean }) =>
      prognosisCall(() => t.write<PrognosisResult & { job?: { id: string; state: string } }>("POST", "/prognosis", body, { timeout: PROGNOSIS_TIMEOUTS.search })),
    documents: (caseId: string) => t.get<CaseDocuments>(`/cases/${enc(caseId)}/documents`),
    // Fetched for every view, never cached: each view of a page is an access the server records.
    page: (docId: string, n: number) => t.get<Loose>(`/documents/${enc(docId)}/pages/${enc(n)}`),
    // The image URL for an <img>, which cannot send a header; the demo user then travels in the cb_demo_user cookie.
    pageImageUrl: (docId: string, n: number) => `${opts.base ?? "/api"}/documents/${enc(docId)}/pages/${enc(n)}/image`,
    // The original of a stored upload, for a download link (a link cannot send a header either); each download is an
    // access-log row ("document.original").
    originalUrl: (docId: string) => `${opts.base ?? "/api"}/documents/${enc(docId)}/original`,
    pipeline: (docId: string) => t.get<DocumentPipeline>(`/documents/${enc(docId)}/pipeline`),
    // The server's verdict on an open intake's uploads; each read is an access-log row ("intake.view").
    intake: (caseId: string) => t.get<IntakeStatus>(`/cases/${enc(caseId)}/intake`),
    transcript: (caseId: string) => t.get<Loose>(`/cases/${enc(caseId)}/transcript`),
    job: (jobId: string) => t.get<Loose>(`/jobs/${enc(jobId)}`),
    // The desktop's poll of a phone upload; not logged per request on the server.
    uploadSession: (id: string) => t.get<UploadSessionPoll>(`/upload-sessions/${enc(id)}`),
    accessLog: () => t.get<Loose>("/admin/access-log"),

    // ---------- case writes ----------
    setStatus: (caseId: string, body: { to: Status; expected_status: Status }) => w<{ slot_released?: boolean }>("POST", `/cases/${enc(caseId)}/status`, body),
    putSlot: (caseId: string, body: { day: string; time: string }) => w<{ warning_cs?: string | null }>("PUT", `/cases/${enc(caseId)}/slot`, body),
    deleteSlot: (caseId: string) => w("DELETE", `/cases/${enc(caseId)}/slot`, {}),
    // version names the protocol version the text was typed against; a newer one on the server is a conflict.
    putProtocol: (caseId: string, body: { version: number; notes?: string; concl?: string; steps?: Step[] }) =>
      w("PUT", `/cases/${enc(caseId)}/protocol`, body),
    // Needs an idempotency key: a retry after a lost answer must not approve twice. The caller keeps the key until
    // the approval is answered (status 0 means the server may have seen it).
    approve: (caseId: string, body: Loose, idem: string) => w("POST", `/cases/${enc(caseId)}/decisions`, body, { idem }),
    newVersion: (caseId: string, body: { expected_decision_id: string | null }) => w("POST", `/cases/${enc(caseId)}/decisions/new-version`, body),
    confirmQuestion: (caseId: string, body: Loose) => w("POST", `/cases/${enc(caseId)}/question/confirm`, body),
    putEdit: (caseId: string, key: string, body: Loose) => w("PUT", `/cases/${enc(caseId)}/edits/${enc(key)}`, body),
    deleteEdit: (caseId: string, key: string, body: Loose) => w("DELETE", `/cases/${enc(caseId)}/edits/${enc(key)}`, body),
    // By alert ID ("al-" and 8 hex digits) of the current run; the latest event is the alert's state.
    alertEvent: (caseId: string, alertId: string, body: { action: "ack" | "resolved" | "reopen"; expected_state: "open" | "ack" | "resolved" }) =>
      w("POST", `/cases/${enc(caseId)}/alerts/${enc(alertId)}/events`, body),
    // A doctor confirms one fact of the current run, or withdraws the confirmation; expected_state is the state the
    // page showed (packages/domain/src/confirmations.ts confirmationState).
    factConfirmation: (caseId: string, factId: string, body: { action: "confirm" | "withdraw"; expected_state: "unconfirmed" | "confirmed" | "changed" }) =>
      w("POST", `/cases/${enc(caseId)}/facts/${enc(factId)}/confirmations`, body),
    breakGlass: (caseId: string, body: { reason: string }) => w("POST", `/cases/${enc(caseId)}/break-glass`, body),

    // ---------- tasks, sessions, attendance ----------
    patchTask: (id: number | string, body: { done: boolean; expected_done: boolean }) => w("PATCH", `/tasks/${enc(id)}`, body),
    patchSuggestion: (id: number | string, body: Loose) => w("PATCH", `/suggestions/${enc(id)}`, body),
    confirmSuggestion: (id: number | string, body: Loose = {}) => w("POST", `/suggestions/${enc(id)}/confirm`, body),
    dismissSuggestion: (id: number | string, body: Loose = {}) => w("POST", `/suggestions/${enc(id)}/dismiss`, body),
    sendDigest: (body: Loose = {}) => w("POST", "/notifications/digest", body),
    startSession: (body: { day: string }) => w("POST", "/sessions", body),
    endSession: (day: string) => w("DELETE", `/sessions/${enc(day)}`, {}),
    putAttendance: (key: string, body: Loose) => w("PUT", `/attendance/${enc(key)}`, body),
    // View events the server cannot see; codes and ids only, never free text.
    auditEvent: (body: { code: string; case_id?: string; target?: string }) => w("POST", "/audit/events", body),

    // ---------- new patient and intake ----------
    // A referral from "Nový pacient". With intake: true the case opens for intake (visible to its creator only); the
    // idempotency key makes a retry after a lost answer return the same case instead of a second one.
    createCase: (body: NewCaseBody, idem: string) => w<CreatedCase>("POST", "/cases", body, { idem }),
    // The bundle holds identity; the server logs the import and keeps only its hash.
    fhirReferral: (bundle: unknown) => w<FhirReferral>("POST", "/fhir/referral", bundle),

    // ---------- NIS (issue #22) ----------
    nisStatus: (caseId: string) => t.get<NisStatus>(`/cases/${enc(caseId)}/nis`),
    // A NIS record's internal ID ("Observation/8812"), never an identity value, goes in the query.
    nisRecord: (caseId: string, resource: string, system: string) => t.get<NisRecord>(`/cases/${enc(caseId)}/nis/record`, { query: { resource, system } }),
    // The birth number only when the patient row has none; it travels in the body, never in the URL.
    nisSearch: (caseId: string, body: { birth_number?: string }) => w<NisSearch>("POST", `/cases/${enc(caseId)}/nis/search`, body),
    nisLink: (caseId: string, body: { nis_patient_id: string; birth_number?: string; confirm_unverified?: boolean }) =>
      w<{ link: NisLink | null }>("POST", `/cases/${enc(caseId)}/nis/link`, body),
    // Unlinking withdraws the documents the import brought into the patient's cases (issue #22); the counts say how
    // many went, how many could not go yet, and in how many cases the viewer may not act.
    nisUnlink: (caseId: string) =>
      w<{ link: null; documents: { withdrawn: number; withdraw_pending: number; not_allowed: number } }>("DELETE", `/cases/${enc(caseId)}/nis/link`, {}),
    completeIntake: (caseId: string) => w<IntakeCompleted>("POST", `/cases/${enc(caseId)}/intake/complete`, {}),
    discardIntake: (caseId: string) => w<{ discarded: string }>("DELETE", `/cases/${enc(caseId)}/intake`, {}),
    // One file per request, raw body (api/src/routes/documents.ts); the file name travels URI-encoded in X-File-Name,
    // because a header carries ASCII only.
    uploadDocument: (caseId: string, file: Blob, fileName: string) =>
      t.upload<WriteReply<{ document: UploadDoc }>>("POST", `/cases/${enc(caseId)}/documents`, file, file.type || "application/octet-stream", {
        headers: { "X-File-Name": encodeURIComponent(fileName) },
        timeout: 120000,
      }),
    deleteDocument: (docId: string) => w<{ removed: string }>("DELETE", `/documents/${enc(docId)}`, {}),
    withdrawDocument: (docId: string, reason: WithdrawReason) => w<{ document: UploadDoc }>("POST", `/documents/${enc(docId)}/withdraw`, { reason }),
    processDocument: (docId: string) => w("POST", `/documents/${enc(docId)}/process`, {}),
    // The answer carries the session's token once; it goes only into the QR code, never into text or logs.
    createUploadSession: (body: { case_id: string; target: UploadTarget }) => w<CreatedUploadSession>("POST", "/upload-sessions", body),
    deleteUploadSession: (id: string) => w<UploadSession>("DELETE", `/upload-sessions/${enc(id)}`, {}),
    // The same end of a session, sent while the tab closes (pagehide), so the code does not stay valid for 15 minutes.
    deleteUploadSessionOnUnload: (id: string) => t.sendOnUnload("DELETE", `/upload-sessions/${enc(id)}`, {}),

    // ---------- recording ----------
    // Our server mints the speech service's single-use realtime token and builds the socket URL, so the speech key
    // never reaches the page. The answer is not a write reply: it is the address alone.
    sttToken: () => t.write<{ ws_url: string; expires_in_s: number }>("POST", "/stt/token", {}),
    startRecording: (body: { session_day: string | null; case_id: string | null }) => w("POST", "/recordings", body),
    endRecording: (id: string, body: { end_reason: string; case_id: string | null }) => w("PATCH", `/recordings/${enc(id)}`, body),
    transcriptLines: (caseId: string, body: { recording_id: string; lines: unknown[] }) => w("POST", `/cases/${enc(caseId)}/transcript/lines`, body),
    // Raw PCM; segments map the part's audio to the cases discussed while it was recorded (X-Audio-Segments).
    audioPart: (caseId: string, n: number, bytes: ArrayBuffer | Uint8Array, p: { recording_id: string; final: boolean; segments: unknown }) =>
      t.upload<WriteReply<Loose>>("PUT", `/cases/${enc(caseId)}/transcript/audio/parts/${enc(n)}`, bytes, "application/octet-stream", {
        query: { recording_id: p.recording_id, final: p.final ? 1 : 0 },
        headers: { "X-Audio-Segments": JSON.stringify(p.segments) },
        timeout: 60000,
      }),
    retryJob: (jobId: string) => w("POST", `/jobs/${enc(jobId)}/retry`, {}),

    // ---------- staff and administration ----------
    addDepartment: (body: { name: string }) => w("POST", "/staff/departments", body),
    deleteDepartment: (id: string) => w("DELETE", `/staff/departments/${enc(id)}`, {}),
    addPerson: (deptId: string, body: Loose) => w("POST", `/staff/departments/${enc(deptId)}/people`, body),
    patchPerson: (id: string, body: Loose) => w("PATCH", `/staff/people/${enc(id)}`, body),
    addTeam: (body: TeamBody) => w("POST", "/staff/teams", body),
    patchTeam: (id: string, body: TeamBody) => w("PATCH", `/staff/teams/${enc(id)}`, body),
    setTeamMembers: (id: string, user_ids: string[]) => w("PUT", `/staff/teams/${enc(id)}/members`, { user_ids }),
    deleteTeam: (id: string) => w("DELETE", `/staff/teams/${enc(id)}`, {}),
    eraseCase: (caseId: string, confirm: string) => w<{ files_left: boolean }>("DELETE", `/cases/${enc(caseId)}`, { confirm }),
    setCaseTeam: (caseId: string, team_id: string) => w("POST", `/cases/${enc(caseId)}/team`, { team_id }),
    deletePerson: (id: string) => w("DELETE", `/staff/people/${enc(id)}`, {}),
    resetStaff: () => w("POST", "/staff/reset", {}),
    resetDemo: (body: { confirm: string }) => w("POST", "/admin/reset-demo", body),
    // Wakes the page reader's instances before a demo; ok when all of them answered.
    warmPipeline: () => w<{ ok: boolean; ready: number; of: number; versions: Record<string, unknown> | null }>("POST", "/admin/pipeline/warm", {}),
  };
}
