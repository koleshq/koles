-- 0024_file_transcript down (hand-written): drop the transcript of audio files (ADR 0018 §4). The `transcript` keys of
-- core.file snapshots in core.entity stay: they are data of core.entity, which older migrations own.
alter table core.file drop column transcript_at;
alter table core.file drop column transcript_by;
alter table core.file drop column transcript;
