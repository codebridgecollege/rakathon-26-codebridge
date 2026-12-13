# English, the alerts of an extraction run (codebridge.extraction/2, alerts[].message). One message per alert rule,
# named alert-<rule>. Arguments: $fact, $fact_a, $fact_b are fact IDs the view renders as that fact's line;
# $document is a document or part ID the view renders as its title; $field is a code. Messages are "label: value",
# so no argument needs a grammatical case. The model's own explanation is the alert's note, in the content language.
# Written by fixtures/convert/convert_v2.py from its MESSAGES table; edit the table and rerun, not this file.

alert-request-without-result = Request without a result in the available documentation: { $fact }

alert-original-report-missing = Original report missing from the available documentation, cited only: { $fact }

alert-mdt-question-missing = Explicit question for the MDT { -gap-not-stated-f }. Purpose according to the document: { $fact }

alert-suspicion-not-verified = Suspicion without histological or other confirmation in the available documentation: { $fact }

alert-document-date-not-stated = Date of the document { $document }: { -gap-not-stated }

alert-lab-draw-date-not-stated = Sample date of the lab values in { $document }: { -gap-not-stated }

alert-reading-uncertain = Uncertain reading: { $fact }

alert-patient-field-missing = { $field ->
    [age] Age
    [birth_number] Birth number
   *[other] Patient detail
}: { -gap-not-stated }

alert-consultation-form-missing = Consultation form not found in the available documentation.

alert-comparison-imaging-missing = No earlier examination for comparison found in the available documentation: { $fact }

alert-exam-attribution-unclear = Unclear which examination the finding belongs to: { $fact }

alert-date-contradiction = Different dates for the same examination: { $fact_a }; { $fact_b }

alert-response-assessment-differs = The treatment response assessment differs within the documentation: { $fact_a }; { $fact_b }

alert-cycles-differ = The number of indicated and documented cycles differs: { $fact }

alert-page-order-unclear = The page order and the latest conclusion of the document are not clear: { $document }

alert-dosing-differs = The dosing of a drug differs between parts of the documentation: { $fact_a }; { $fact_b }

alert-original-reports-missing = Original reports of cited examinations missing from the available documentation, count: { $count }

alert-lab-value-differs = Different values of the same lab test from the same sample: { $fact_a }; { $fact_b }

alert-stage-differs = Different stage of the same kind for the same date: { $fact_a }; { $fact_b }

alert-performance-status-differs = Different performance status for the same date: { $fact_a }; { $fact_b }

alert-metastasis-status-differs = A metastasis at the same site for the same date is stated once and excluded once: { $fact_a }; { $fact_b }

alert-histology-grade-differs = Different grade of the same histology specimen: { $fact_a }; { $fact_b }

alert-therapy-stop-before-start = The therapy's stop date is earlier than its start date: { $fact }

alert-date-after-processing = The date of a past event is later than the date the documentation was processed: { $fact }

alert-result-before-request = The result is dated before the request: { $fact_a }; { $fact_b }

alert-brief-unverified-withheld = The summary states verified items only; items to verify are not in it, count: { $count }

alert-brief-sentences-dropped = Sentences the cited items did not back were left out of the summary, count: { $count }

alert-poor-copy = Poorly readable document, ask for a better copy: { $document }

alert-identity-conflict = The page belongs to another patient; its items are not shown: { $document }, p. { $page }

# The NIS import withdrew a document it had brought (issue #22). See the Czech file.
alert-nis-document-withdrawn = { $reason ->
        [nis_voided] A document from the NIS was taken out of the case because the NIS voided it: { $nis_document }
        [nis_unlinked] A document from the NIS was taken out of the case because the patient was unlinked from the NIS record: { $nis_document }
        [nis_removed] A document from the NIS was taken out of the case because the NIS no longer holds it: { $nis_document }
       *[other] A document from the NIS was taken out of the case because the NIS no longer holds it: { $nis_document }
    }

# The AI did not read a document, or pages of it. See the Czech file.
ai-not-read-reason = { $reason ->
        [identifier] The document was not sent to the AI: personal data remained in the text that could not be hidden.
        [budget] The AI limit for today is used up.
        [unavailable] The AI service did not answer.
        [too_large] The document is too long for the AI.
        [refused] The AI service refused to process the document.
        [off] The AI is not switched on on the server.
        [identity] The document was not sent to the AI: the patient's identity on its pages was not verified.
        [identity_conflict] The document was not sent to the AI: its pages may belong to another patient.
       *[other] The AI did not read the document (code { $code }).
    }
alert-ai-not-read = { $scope ->
        [image] The AI did not read the image of pages { $pages } of { $document }. { ai-not-read-reason } Items from these pages come from the text reading and are marked for checking.
       *[pages] The AI did not read pages { $pages } of { $document }. { ai-not-read-reason } Items from these pages are missing from the overview; read them in the original.
    }
