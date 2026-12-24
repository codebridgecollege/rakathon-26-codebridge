# Comparing models for fact extraction

Status: 2026-12-24. A small comparison for the proof of concept, on synthetic documents only. The full comparison
waits for funding (Juro, 2026-12-24); its outline is at the end.

**Fact extraction** is the step that turns a document's page text into the facts the doctor sees (diagnoses, imaging,
treatment, plans), each with its quote and date. It runs on `openai/gpt-6-luna` at reasoning effort "low" on the
OpenRouter endpoint `azure/eu` ([the switch](2026-11-06-openrouter-switch.md)), one call per document part (one
report of a multi-report file).

## The decision, and why

Which model extracts the facts, so that the demo catches what the documents say. On 2026-12-20 the re-read of all
pipeline cases showed the problem: synthetic patient NO-020 came back with 15 facts where the previous run had 33. Our
checks removed none. Luna returned fewer and left out the sepsis, the acute kidney injury and five other diagnoses.
Our evaluation (`pipeline/eval.py`) checks named failure cases, not how much of a document is extracted, so it would
not notice.

Juro asked for two candidates only, Claude Opus 5.6 and Gemini Neon, and for the run to stay cheap.

## How it was run

- **Same input as production.** `api/scripts/model-compare.ts` reads the outputs production stored for each document
  (page readings, parts, identity results) and builds the request the Worker's extract step builds (`readingFor`,
  `buildPayload`, pseudonymization), with only the model and endpoint swapped. The answers go through the Worker's
  checks (`draftDocument`). Rebuilding Luna's stored answers this way gave exactly the facts production stored, for
  all 20 documents downloaded.
- **Documents.** 16 synthetic documents: the 10 FNO challenge patients (NO-002 to NO-020), NO-S01, the report and
  findings of NO-101 and NO-106, and the lung cases C-NO-101 and C-NO-106. The four lab sheets of NO-101 and NO-106
  were left out: Luna extracts nothing from them, their values come from the page pipeline.
- **Models.**

| Model | Endpoint | Effort | Price per M tokens (in / out) |
|---|---|---|---|
| `openai/gpt-6-luna` (baseline, stored answers) | `azure/eu` | low | $0.10 / $0.50 |
| `anthropic/claude-opus-5.6` | `google-vertex/europe`, zero retention off | medium, and low on 5 documents | $4 / $20 |
| `google/gemini-4-neon` | `google-vertex/eu` | medium | $3 / $15 |

- **Endpoints.** Opus 5.6 has no EU endpoint with zero data retention yet (released 2026-12-21); Juro allowed running
  it with zero retention off on synthetic documents (2026-12-24). Training on the data stays refused on every call.
  Gemini Neon is on `google-vertex/eu`, a tag the catalog does not list. That these endpoints are in the EU rests on
  their names: OpenRouter's catalog lists only `google-vertex/global` for both models.
- **Limits.** First with the Worker's request limit of 120 s, then the calls that timed out again with 240 s.
- **Scoring.** `pipeline/model_compare.py` matches facts across models (same kind and date, half their words shared)
  and lists the differences; those were read against the documents by hand. One run per model, so run-to-run spread
  is not measured.

Cost: about $14 in all, with the timed-out and cut-off calls.

## Results

| Model | Facts | Marked "ověřit" | Calls that failed |
|---|---|---|---|
| Luna | 390 | 133 (34 %) | 0 |
| Opus 5.6, medium | 481 | 118 (25 %) | 1 (NO-009, see below) |
| Gemini Neon, medium | 385 | 84 (22 %) | 3 (NO-009, NO-013, one part of NO-S01) |

Facts per document, where they differ most:

| Document | Luna | Opus | Neon |
|---|---|---|---|
| NO-011 | 21 | 43 | 55 |
| NO-013 | 27 | 56 | 0 (failed) |
| NO-015 | 4 | 15 | 14 |
| NO-018 | 14 | 28 | 27 |
| NO-020 | 15 | 45 | 40 |

What the differences are:

- **Opus finds what Luna leaves out, and it is real.** On NO-020 it extracts the sepsis, the acute kidney injury and
  the other comorbidities, the cardiac history (two-vessel disease, PCI, echo 3/2023), the statin and ezetimib, and
  the oedema after amlodipine. The same holds on NO-013, NO-015 and NO-018: past fractures, operations, negated
  findings of the MR report, medication.
- **Opus loses almost nothing Luna found.** Outside NO-009, only 5 of Luna's facts have no counterpart in Opus. The
  NO-S01 progression is there as the MR of 29.9.2026 "progrese dle RANO" and a diagnosis with status progression; the
  NO-011 cerebellar lesion is there as "drobná postischemická léze v mozečku vlevo", without Luna's measurement.
- **Faithfulness.** 20 random "clear" Opus facts that Luna did not have were checked against their quotes: all 20
  hold, and the 6 negations among them ("bez epi.", "komorový systém bez dilatace", "bez zlepšení stavu stran
  anakuze") are kept as negations. Twenty facts without an error show only that the error rate is likely below about
  15 %.
- **Effort low is enough.** On the four longest documents Opus at effort low found about as many facts as at medium
  (NO-011 43 / 43, NO-013 53 / 56, NO-020 38 / 45) and was faster (82 to 112 s against 102 to 131 s).
- **Neon is out.** It finds about as much as Opus where it finishes, but it is slower (100 to 160 s on the longer documents) and
  fails more often, also with 240 s.

## Two limits Opus hits

- **Time.** At the Worker's 120 s per request, Opus timed out on 3 of 22 calls. The 120 s was set on 2026-10-19 for
  Luna on the hackathon gateway, not measured. The real bound is the workflow step's 5 minutes (`MODEL_STEP`), so the
  request limit can rise to 240 s (with `MODEL_DEADLINE_MS` at 270 s).
- **Output length.** On NO-009 (a 3-page outpatient report) Opus hit the 24,000-token output cap at medium and at low
  effort. It was not rambling: it had written about 85 complete facts, and only 1,511 tokens went to reasoning. Each
  fact costs about 250 tokens because the strict schema makes every fact carry all 31 fields, mostly as null. Sent
  page by page, the same report came back whole: 90 facts, no call over 97 s, the largest answer 15,700 tokens.

## Recommendation

Opus 5.6 at effort low, one call per page instead of per part, with a 240 s request limit. It catches far more of the
documents than Luna, keeps negations, and fits the workflow's limits that way.

What it costs and changes:

- **Price.** About $0.15 to $0.40 per page against Luna's $0.005: re-reading all 61 demo documents is roughly $15
  to $25.
- **Zero data retention.** Until Opus 5.6 has an EU endpoint with zero retention, production would send the demo
  orgs' documents to an endpoint that may keep them. The demo orgs should then hold only confirmed synthetic files;
  NO-112 (unknown provenance) and B-NO-100 (unconfirmed file) are there now.
- **Code.** The extract step sends one call per page, the request limit rises, the route's zero-retention setting
  becomes configurable, and the comment on Anthropic's 16-nullable limit in `api/src/prompts/index.ts` goes. The brief
  and discussion summaries use the same model setting, so they would move to Opus too unless split.

Not done yet: the "what was missed" pass, a second call that gets the page and the facts found and returns only what
is missing. With Opus it is worth measuring whether it still adds anything, on the same documents, once there is
credit.

## After funding: the full comparison

- Reference lists of expected facts per document, drafted by two models of different companies and checked by a
  person who reads Czech clinical text, with critical items (diagnoses, stage, histology, metastases, newest imaging,
  current treatment) scored separately.
- More candidates: Luna at medium effort, GPT-6.1 Terra, GPT-6.2 Sol, Claude Sonnet 5.6 (`google-vertex/europe`,
  takes the strict schema), Mistral Large 4 (`mistral/zdr`, region unconfirmed), and GPT-6.3 Astra as the ceiling.
- Three runs per setup, to measure how much a re-read changes what the doctor sees.
- The "what was missed" pass as part of every setup, with its own faithfulness check.
- The brief scored after extraction, and the safety expectations in `samples/expected` checked in every run.

## Privacy

Only synthetic documents, pseudonymized before sending as in the Worker. Their text went through OpenRouter to Google
Vertex (Opus with zero retention off, Neon with it on). The downloaded readings and the answers stay in `api/.cache/`
(gitignored). NO-112 and B-NO-100 were not used.
