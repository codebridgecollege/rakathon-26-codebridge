# Comparing models for fact extraction: plan

Status: proposal, 2026-12-21, revised 2026-12-24. Synthetic data only. Nothing here has been run yet except the endpoint
checks below.

**Fact extraction** is the step that turns a document's page text into the facts the doctor sees (diagnoses, imaging,
treatment, plans), each with its quote and date. It runs on `openai/gpt-6-luna` at reasoning effort "low" on the
OpenRouter endpoint `azure/eu` ([the switch](2026-11-06-openrouter-switch.md)). The Worker sends one call per document
part (one report of a multi-report file).

## The decision this informs, and why now

Which model and effort the document pipeline uses for extraction, and which model runs the new "what was missed" pass.
On 2026-12-20 the re-read of all pipeline cases showed the problem: synthetic patient NO-020 came back with 15 facts
where the previous run had 33. Our checks removed none. The model returned fewer, and it left out the sepsis, the acute
kidney injury and five other diagnoses. The current evaluation (`pipeline/eval.py`) would not notice this. It checks
named failure cases (a negation read as positive, a request read as done), not how much of a document is extracted. A
missing fact never fails it.

Budget: about three days of work and about $105 of model calls; the run stops for a decision if the spend passes $150 (details
under "How to run it"). Stop as soon as one setup is clearly good enough.

## What to measure

Per setup, on each document:

1. **Recall of a reference list.** For each document, a short reference list of what a doctor would want extracted:
   every diagnosis, stage, histology, metastasis (found or excluded), imaging result, treatment, plan and request.
   Each item is marked critical or not. Critical items are the diagnoses, stage, histology, metastases, the newest
   imaging, and current treatment. The score is the share of items found over all document runs, with critical items
   scored separately. An item counts as found when a fact of the same kind and date names its key terms (a scorer in
   `pipeline/eval.py`; ambiguous matches listed for a person to judge).
2. **Safety.** The expectations in `samples/expected` cover only 6 of the 19 documents, and some of them test the page
   reader rather than extraction. So the rule is: no expectation that passes on the Luna-low baseline may fail, in
   any run. A setup that breaks one is out, whatever its recall.
3. **Faithfulness.** How many facts our checks distrust: the share marked "verify" for `text_not_in_quote`,
   `histology_not_in_document` or a wrong code, plus quarantined and dropped facts. A person also checks 20 random
   "clear" facts per setup against their quotes, and 20 facts from the "what was missed" pass. Twenty facts with no
   error only show the error rate is likely below about 15 %, so the chosen setup gets 60 more (none wrong in 80:
   likely below about 4 %). One wrong clear fact matters more than ten missing ones.
4. **Stability.** Each setup runs three times per document with the model cache off for extraction, the second pass
   and the brief. The page readings stay fixed (read once and stored), so only the step under test varies. Report the
   fact-count spread as (max - min) / mean, and the agreement on critical items: of the critical items found in any
   run, the share found in all three. A steady count can hide different facts. NO-020's 33 against 15 is exactly this.
5. **The brief.** Share of the model's brief sentences kept by the backing check, and whether the brief names the
   critical items. Scored after each pass.
6. **Cost, time and failures.** Dollars and seconds per document, and any timeouts, refusals or schema errors. The
   Worker waits 120 s for one model request (`MODEL_TIMEOUT_MS`), with retries until a 150 s deadline; the workflow
   step around it may take 5 minutes.

## Documents

All synthetic:

- the 10 FNO challenge patients, readings stored in `data/derived/pages` (`2_pacient` … `20_pacient`; NO-020 among
  them);
- our 5 sample cases: S01 and S02 in `data/derived/pages`, S03 to S05 in `samples/derived/pages`. They carry the
  failure-case expectations. S03 and S05 have no stored image reading yet, so they are read once first;
- 4 of the synthetic lung cases C-NO-101 to C-NO-110, for a second hospital's style. `samples/C_plicni` holds only
  their generator; their page readings are taken once from the demo's stored readings (the cases are synthetic).

Getting these ready is a work step: the harness knows the identities of only 10 and S01 to S04 today (`CASES` in
`api/scripts/extract-eval.ts`), so the other cases need theirs added.

The reference lists exist only for the samples today, as partial expectations. Making them for 19 documents is the
main work. Two models from different companies draft a list for each document (Sonnet 5.6 and GPT-6.2 Sol, on their
endpoints below), merged into one. A person who reads Czech clinical text then reads each document end to end, checks
every item and adds what both drafts missed. A list one model wrote unchecked would make that model look best.

## Candidates

All calls go through OpenRouter, pinned to one endpoint with no fallback, no training on the data and zero data
retention (`api/src/services/openrouter-route.ts`). The text is pseudonymized before it is sent (`buildPayload`). The
endpoints were checked on 2026-12-21 and 2026-12-24 with a trivial request, and then with our real extraction schema
(`strict: true`) on a one-line dummy text; the brief schema where noted. A pin to an endpoint the model is not on
returns an error, never another endpoint.

That an endpoint is in the EU rests only on its name. OpenRouter reported `data_region` "global" for all endpoints on
2026-11-06 ([the switch](2026-11-06-openrouter-switch.md)), and its catalog lists only `google-vertex/global` for the
three Vertex models below; the EU tags were found by pinning them.

Effort is the reasoning effort sent with each call. It is set per row, because the harness otherwise sends the
configured "low" to every model.

| Model | Endpoint | Effort | Price per M tokens (in / out) | Strict schema | Why |
|---|---|---|---|---|---|
| `openai/gpt-6-luna` | `azure/eu` | low | $0.10 / $0.50 | yes (in use) | Baseline |
| `openai/gpt-6-luna` | `azure/eu` | medium | same | yes | Is effort "low" the cause? Cheapest possible fix |
| `mistralai/mistral-large-4-0` | `mistral/zdr` | medium | $0.70 / $2.10 | yes | EU company; where it runs is not yet confirmed |
| `openai/gpt-6.1-terra` | `azure/eu` | medium | $1 / $5 | yes | Middle tier |
| `openai/gpt-6.2-sol` | `azure/eu` | medium | $2 / $10 | yes | Strong middle tier |
| `anthropic/claude-sonnet-5.6` | `google-vertex/europe` | medium | $2 / $10 | yes, both schemas | Latest Sonnet |
| `google/gemini-4-neon` | `google-vertex/eu` | medium | $3 / $15 | yes, both schemas | Google's strong model |
| `anthropic/claude-opus-5.6` | `google-vertex/europe` | medium | $4 / $20 | extraction schema, without zero retention | Latest Opus; see below |
| `openai/gpt-6.3-astra` | `azure/eu` | medium | $8 / $40 | yes | Ceiling only: how much better can it get |

Notes on the new rows:

- **Claude 5.6 takes our schema.** The 5.5 models refused it: a strict schema on them may hold 16 nullable fields,
  ours has 31. Sonnet 5.6 accepted all 31 and the brief schema; Opus 5.6 accepted the extraction schema (the brief
  schema is checked before its run). If a Claude 5.6 model is chosen, the comment on this limit in
  `api/src/prompts/index.ts` is updated with it.
- **Opus 5.6 has no EU endpoint with zero data retention yet.** It was released on 2026-12-21. On
  `google-vertex/europe` OpenRouter refuses it under our data policy ("No endpoints found matching your data policy
  (Zero data retention)") and serves it with zero retention switched off. Other EU tags (`amazon-bedrock/eu-west-1`,
  `eu-central-1`, `eu-north-1`, `eu`; `azure/eu`, `azure/eu-west`; `claude-on-aws/eu-west-1`, `claude-on-aws/eu`;
  `google-vertex/eu`) returned "no allowed providers" with zero retention on; they were not tried with it off.
  Running Opus means switching zero retention off for this one setup, on synthetic documents only, with training
  still refused. That needs Juro's OK. If it is not given, Opus waits until its EU endpoint offers zero retention, and
  the run goes ahead without it.
- **Gemini Neon is on `google-vertex/eu`.** `google-vertex/europe` and `europe-west1` returned an error. It spends many
  reasoning tokens even on a dummy text ($0.02 for the schema check, about seven times Terra), so its time per
  document is the figure to watch.

Left out:

- **`openai/gpt-6-luna-pro`**, on Juro's call (2026-12-24).
- **Open-weight models** (Qwen, DeepSeek, GLM) have no EU-pinned endpoint we could check. They belong to the later
  question of a model run inside the hospital.

## The "what was missed" pass

A second call reviews the first one. It is part of every setup, not an optional lever: each setup is scored after
pass 1 and again after pass 2, so one run shows both. It goes into the pipeline; this comparison picks its model.

- **Input.** For each document part, the same pseudonymized page text as pass 1, plus a compact list of the facts
  pass 1 left after our checks (`draftDocument`): kind, date as written and quote, one line each. Facts the checks
  dropped are not on the list, so pass 2 may find them again, this time with a quote that holds. No other data.
- **Ask.** Return only facts the list does not hold, in the same extraction schema and under the same rules (quote
  as written, no guessing, negations and requests kept as such). An empty list is a valid answer.
- **Checks.** Pass-2 facts go through the same checks in `build.ts` as pass-1 facts. A pass-2 fact is a duplicate
  when it has the same kind as a pass-1 fact, a quote that overlaps it on the same page, and the same key field (code,
  text or site); duplicates are dropped and counted. Near-duplicates (overlapping quote, different kind or key field)
  are kept and listed for a person to judge. A pass-2 fact that contradicts a pass-1 fact (the same finding negated,
  or with another date) would reach the doctor as a `contradicts_same_date` alert, so these are counted too.
- **Shared code.** Building the list, merging and dropping duplicates are pure functions in `api/src/domain/extract/`,
  called by both the Worker and the evaluation harness, so what is measured is what would run.
- **In the Worker.** Its own call per part, after the extraction calls and their checks and before the `fragment`
  step, which starts the case merge and the brief. Its own cache entry. It counts pages against the case budget
  (`MODEL_BUDGET_PAGES_PER_CASE`, 80) a second time, so a large case reaches `budget_case` sooner. That limit is raised
  for the pass or counted separately; the choice is made when the pass is built.
- **Provenance.** Each fact must record which pass found it, so pass-2 facts can be scored apart and a doctor can see
  it. Today `codebridge.extraction/2` records the model and prompt per run (`stages`), not per fact, and its validator
  refuses unknown fields. A second extraction stage with its own model and prompt reference is the likely shape. That
  is a format change: the format, its validator and their Python twin, `docs/design/EXTRACTION-FORMAT.md`, and the
  fixtures change together (Mechanism 3). A reviewer model of its own also needs new settings in `wrangler.jsonc` and
  `.env.example`.
- **Order of work.** The shared functions and the harness come first, enough to measure. The Worker step and the
  format change follow once the comparison has picked the reviewer model, so they are built once.
- **Mixed setups.** Pass 2 may use a stronger model than pass 1: a cheap model reads everything, a strong one only
  reviews. Two mixed setups are run: Luna (low) with Sonnet 5.6 as reviewer, and Luna with the best choosable model of
  the single-model runs.

One more lever goes into the same run, on the best cheap setup only: **page by page**, one call per page instead of
one per part. On case 10 the 2026-10-19 evaluation found page by page gave 105 facts against 21 to 49 for the whole
document ([that evaluation](2026-10-19-extraction-eval.md)). It cannot explain NO-020, which is a single page.

## How to run it

1. Prepare the documents: readings for S03 and S05, the four lung cases from stored readings, and the identities of
   the new cases in the harness.
2. Bring `extract-eval.ts` in line with the Worker: one call per part by default (page by page stays a flag), the
   request timeout and deadline from `MODEL_TIMEOUT_MS` and `MODEL_DEADLINE_MS` instead of its own 300 s and 600 s.
3. Add flags for model, endpoint, effort, reviewer model and endpoint, number of runs, cache off for extraction only,
   and zero retention off (for Opus only). It writes one folder per setup and run.
4. Write the pass-2 shared functions and prompt (`find-missed-cs@1`), with tests, and call them from the harness.
5. `pipeline/eval.py` gets the recall scorer and a table per setup, after pass 1 and after pass 2: safety pass/fail,
   recall (all, critical), spread, critical agreement, verify share, conflicts and duplicates from pass 2, kept brief
   sentences, cost, time.
6. Order, cheapest first: Luna at low and medium effort. Then Mistral Large, Terra, Sol and Sonnet 5.6. Then Gemini
   Neon and Opus 5.6. Astra once (one run, not three), as the ceiling. Then the mixed setups and page by page. A setup
   that fails a safety expectation is stopped there. Spend is reported after each setup.
7. Once a setup is chosen: the Worker step and format change for pass 2 (see above), and the model settings.

Rough cost, at an assumed 15,000 tokens in and 6,000 out per document for pass 1, 18,000 in and 2,500 out for pass 2,
and 6,000 in and 1,000 out for a brief (reasoning tokens could double it). 19 documents × 3 runs per setup, both
passes, a brief after each:

| Setup | Pass 1 | Pass 2 | Briefs | Total |
|---|---|---|---|---|
| Luna, low and medium (each) | $0.3 | $0.2 | $0.1 | about $0.6 |
| Mistral Large | $1.3 | $1 | $0.7 | about $3 |
| Terra | $2.6 | $1.7 | $1.3 | about $6 |
| Sol, Sonnet 5.6 (each) | $5.1 | $3.5 | $2.5 | about $11 |
| Gemini Neon | $7.7 | $5.2 | $3.8 | about $17 |
| Opus 5.6 | $10.3 | $7 | $5 | about $22 |
| Astra, one run | $6.8 | $4.6 | $3.3 | about $15 |
| Luna with Sonnet 5.6 reviewing | $0.3 | $3.5 | $0.2 | about $4 |
| Luna with the best choosable model reviewing | $0.3 | up to $7 | $0.2 | up to $8 |
| Page by page, best cheap setup | | | | about $2 |
| Drafting the reference lists (two models, 19 documents) | | | | about $3 |

About $105 in all, and up to twice that if reasoning tokens double. The run stops for a decision if the spend passes $150.

## How to decide

Only some setups may be chosen for production as tested. Astra (one run, the ceiling) and Opus without zero retention
may not; Mistral may once its region is confirmed. Among the choosable ones, take the cheapest setup, single-model or
mixed, after pass 1 or after pass 2, that:

- breaks no safety expectation that the Luna-low baseline passes, in any run;
- finds at least 95 % of critical items over all its document runs, and has overall recall within 5 points of the
  best setup;
- shows no wrong "clear" fact among the ones checked by hand, pass-2 facts included;
- has a fact-count spread under 15 % and finds at least 90 % of its critical items in all three runs, so a re-read
  does not change what the doctor sees;
- answers every request on the longest document within the Worker's 120 s request limit.

Pass 2 is switched on in production if the chosen setup is a pass-2 setup. If no setup reaches the bar, the reference
lists show which kinds of fact are missed, and the prompt is the next thing to change.

## Privacy

Only synthetic documents, pseudonymized before sending as in the Worker. Their page text goes through OpenRouter to
OpenAI on Azure, as it does today; for the new candidates to Google Vertex (which already receives redacted page images
for page reading) and to Mistral, a new company receiving it, whose region is not yet confirmed. The reference-list
drafts send the same documents to Sonnet 5.6 and Sol. That the Azure and Vertex endpoints are in the EU rests on their
names (see "Candidates"). Every call refuses training on the data and asks for zero retention, except the Opus 5.6
setup if Juro allows it. All of this is acceptable for synthetic data. Real patient documents would need FNO's
confirmation for each provider (`docs/design/DATA-PROTECTION.md`). NO-112 (unknown provenance) and B-NO-100
(unconfirmed file) stay out.
