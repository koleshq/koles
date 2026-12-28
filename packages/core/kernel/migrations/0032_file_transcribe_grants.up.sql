-- 0032_file_transcribe_grants (hand-written): the sweep of the transcription job (M4, D40; `spacesToTranscribe`) finds the
-- spaces with a recording still waiting for its transcript. The system role (BYPASSRLS) reads only these columns of a file
-- besides its id and tenant (0009) — never its name, its owner or its text; the work itself runs in each space as the core role.
grant select (transcribe_pending, deleted_at, created_at) on core.file to koles_system;
