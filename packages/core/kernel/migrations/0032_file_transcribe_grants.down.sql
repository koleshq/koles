-- 0032_file_transcribe_grants down (hand-written): the system role reads a file's id and tenant only again (0009).
revoke select (transcribe_pending, deleted_at, created_at) on core.file from koles_system;
