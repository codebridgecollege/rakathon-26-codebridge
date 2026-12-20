-- The drafted question's passages (cases.question_basis_json) named their document by an invented "<document id>.pdf",
-- which the app turned back into an ID by removing ".pdf". The app no longer derives IDs from file names: each passage
-- now carries the document's ID ("doc") and its own file name ("file"). Rows written before this get both from the
-- case's documents; a passage whose name matches no document of the case keeps what it had.
UPDATE cases
SET question_basis_json = (
  SELECT json_group_array(json(x)) FROM (
    SELECT CASE WHEN d.id IS NULL THEN json(j.value)
                ELSE json_set(j.value, '$.source.file', d.file_name, '$.source.doc', d.id) END AS x
    FROM json_each(cases.question_basis_json) j
    LEFT JOIN documents d ON d.org_id = cases.org_id AND d.case_id = cases.id AND d.id || '.pdf' = json_extract(j.value, '$.source.file')
    ORDER BY j.key
  )
)
WHERE question_basis_json IS NOT NULL
  AND json_type(question_basis_json) = 'array'
  AND EXISTS (
    SELECT 1 FROM json_each(cases.question_basis_json) j
    JOIN documents d ON d.org_id = cases.org_id AND d.case_id = cases.id AND d.id || '.pdf' = json_extract(j.value, '$.source.file')
    WHERE json_extract(j.value, '$.source.doc') IS NULL
  );
