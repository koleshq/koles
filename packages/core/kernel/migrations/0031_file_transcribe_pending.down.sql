-- 0031_file_transcribe_pending down (hand-written): back to 0030 — recordings no longer wait for a transcript in the database
-- (the queue `core.file.transcribe` and the sweep have nothing to read) and forget their measured length; files keep what
-- transcripts they have.
drop index core.file_transcribe_pending;
alter table core.file drop column duration_ms;
alter table core.file drop column transcribe_pending;
