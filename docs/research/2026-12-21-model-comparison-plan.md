# Comparing models for fact extraction: plan

Status: proposal, 2026-12-21. Synthetic data only. Nothing here has been run yet except the endpoint checks below.

**Fact extraction** is the step that turns a document's page text into the facts the doctor sees (diagnoses, imaging,
treatment, plans), each with its quote and date. It runs on `openai/gpt-6-luna` at reasoning effort "low" on the
OpenRouter endpoint `azure/eu` ([the switch](2026-11-06-openrouter-switch.md)).

## The decision this informs, and why now

Which model and effort the document pipeline uses for extraction. On 2026-12-20 the re-read of all pipeline cases
showed the problem: synthetic patient NO-020 came back with 15 facts where the previous run had 33. Our checks removed
none. The model returned fewer, and it left out the sepsis, the acute kidney injury and five other diagnoses. The
current evaluation (`pipeline/eval.py`) would not notice this. It checks named failure cases (a negation read as
positive, a request read as done), not how much of a document is extracted. A missing fact never fails it.

Budget: about two days of work and under $50 of model calls. Stop as soon as one setup is clearly good enough.

## What to measure

Per setup, on each document:

1. **Recall of a reference list.** For each document, a short reference list of what a doctor would want extracted:
   every diagnosis, stage, histology, metastasis (found or excluded), imaging result, treatment, plan and request.
   Each item is marked critical or not. Critical items are the diagnoses, stage, histology, metastases, the newest
   imaging, and current treatment. The score is the share of items found, with critical items scored separately.
   An item counts as found when a fact of the same kind and date names its key terms (a scorer in `pipeline/eval.py`;
   ambiguous matches listed for a person to judge).
2. **Safety.** The existing expectations in `samples/expected` must all pass in every run: no negation read as
   positive, no patients mixed up, no request read as done. A setup that fails one is out, whatever its recall.
3. **Faithfulness.** How many facts our checks distrust: the share marked "verify" for `text_not_in_quote`,
   `histology_not_in_document` or a wrong code, plus quarantined and dropped facts. A person also checks 20 random
   "clear" facts per setup against their quotes. One wrong clear fact matters more than ten missing ones.
4. **Stability.** Each setup runs three times per document with the cache off. Report the spread of fact counts and of
   recall. NO-020's 33 against 15 is exactly this.
5. **The brief.** Share of the model's brief sentences kept by the backing check, and whether the brief names the
   critical items.
6. **Cost, time and failures.** Dollars and seconds per document, and any timeouts, refusals or schema errors.
   The Worker's model step times out at 120 s.

## Documents

All synthetic, all with stored page readings, so no page reading is repeated:

- the 10 FNO challenge patients (`data/derived/pages/2_pacient` … `20_pacient`; NO-020 among them);
- our 5 sample cases S01–S05 (`samples/derived/pages`), which carry the failure-case expectations;
- 4 documents from the synthetic lung cases (`samples/C_plicni`), for a second hospital's style.

The reference lists exist only for the samples today, as partial expectations. Making them for about 19 documents is
the main work. A strong model drafts each list from the page text, then a person who reads Czech clinical text checks
every item against the document. A list a model wrote unchecked would make that model look best.

## Candidates

The endpoints were checked on 2026-12-21 with a trivial request. A pin to an endpoint the model is not on returns
404. "Strict schema" means the endpoint accepted our real extraction schema with `strict: true`.

| Model | Endpoint | Price per M tokens (in / out) | Strict schema | Why |
|---|---|---|---|---|
| `openai/gpt-6-luna`, effort low | `azure/eu` | $0.10 / $0.50 | yes (in use) | Baseline |
| `openai/gpt-6-luna`, effort medium | `azure/eu` | same | yes | Is effort "low" the cause? Cheapest possible fix |
| `openai/gpt-6-luna-pro` | `azure/eu` | $0.10 / $0.50 | not checked | Same catalog price as Luna |
| `openai/gpt-6.1-terra` | `azure/eu` | $1 / $5 | not checked | Middle tier |
| `openai/gpt-6.2-sol` | `azure/eu` | $2 / $10 | yes | Strong middle tier |
| `openai/gpt-6.3-astra` | `azure/eu` | $8 / $40 | not checked | Ceiling only: how much better can it get |
| `mistralai/mistral-large-4-0` | `mistral/zdr` | $0.70 / $2.10 | yes | EU company, zero data retention; where it runs is not yet confirmed |

Left out, with the reason:

- **Claude Sonnet 5.5 and Opus 5.5** answer on `google-vertex/europe` and `amazon-bedrock/eu-west-1`. Neither endpoint
  accepts our strict extraction schema ("Provider returned error" on Vertex; no endpoint for the parameters on
  Bedrock). The cause found on 2026-11-06 was that a strict schema on Anthropic's models may hold 16 nullable fields,
  and ours has 31. Testing them needs either a slimmer schema or non-strict JSON checked by our own validator. That is
  worth doing only if no candidate above reaches the bar.
- **Gemini** models on OpenRouter run on `google-vertex` and `google-ai-studio` without an EU pin
  (`google-vertex/europe` returns 404).
- **Open-weight models** (Qwen, DeepSeek, GLM) have no EU-pinned endpoint we could check. They belong to the later
  question of a model run inside the hospital.

## Other ways to improve recall, measured the same way

A bigger model is not the only lever. Two cheap ones go into the same run:

- **Smaller calls.** Extract each document part (report) in its own call instead of the whole document. A long
  discharge report may lose its secondary diagnoses in one large answer.
- **A second, "what was missed" pass.** The same model gets the page text and the facts already found, and returns
  only facts missing from the list. The usual checks apply to them. This is the review step discussed after NO-S01.

## How to run it

1. `extract-eval.ts` gets flags for model, endpoint, number of runs and no cache, and writes one folder per setup and
   run. It already sends exactly what the Worker sends, applies the same checks, and takes `--effort`.
2. `pipeline/eval.py` gets the recall scorer and a table per setup: safety pass/fail, recall (all, critical), spread,
   verify share, kept brief sentences, cost, time.
3. Order, cheapest first: Luna at medium effort and Luna Pro. Then Terra, Sol and Mistral Large. Astra once, as the
   ceiling. Then the two levers on the best cheap setup.

Rough cost, at an assumed 15,000 tokens in and 6,000 out per document (reasoning tokens could double it):
19 documents × 3 runs per setup is about $1 for each Luna setup, $3 for Terra, $6 for Sol, $1 for Mistral Large and
$20 for Astra.

## How to decide

Take the cheapest setup that:

- passes every safety expectation in every run;
- finds every critical item in at least 95 % of runs, and overall recall within 5 points of the best setup;
- has a fact-count spread small enough that a re-read does not change what the doctor sees (target: under 15 %);
- stays under the 120 s model step on the longest document.

If no setup reaches it, the "what was missed" pass on the best one is the next step, before a schema change for
Claude.

## Privacy

Only synthetic documents. Their page text goes to OpenAI on Azure EU, as it does today. Mistral would be a new
company receiving it, which is acceptable for synthetic data. Real patient documents would need FNO's confirmation
for each provider (`docs/design/DATA-PROTECTION.md`). NO-112 (unknown provenance) and B-NO-100 (unconfirmed file) stay
out.
