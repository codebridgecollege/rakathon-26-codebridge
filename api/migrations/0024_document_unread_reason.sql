-- Why an upload's content is not read (user decision 2026-12-13, Juro: "we MUST NOT create a system that lies to its
-- users"). A file whose content is kept but that the pipeline cannot read (a format it does not read, or a file over
-- UPLOAD_MAX_BYTES) is "stored, not read"; a file of which only the name and size are kept says why (the org keeps
-- content of the demo's prepared files only, or the file is empty). NULL for a document the pipeline can read, for the
-- seeded documents, and for rows written before this column. A column, not a new documents.state value: the state's
-- CHECK cannot change without rebuilding the documents table with its foreign keys and triggers, and such a document
-- stays 'stored' (never read, removable like any unprocessed upload). The demo reset deletes these rows with every
-- other upload (demo_reset_uploads, 0011).
ALTER TABLE documents ADD COLUMN unread_reason TEXT CHECK (unread_reason IS NULL OR unread_reason IN ('format','too_large','empty','not_kept'));
