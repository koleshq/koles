/**
 * Transcription of audio files (ADR 0018 §4, owner's decision Q3): the `Transcriber` capability, a deterministic fake as the
 * only implementation, and the transcript as a field of the file that its author corrects by hand.
 *
 *   Transcriber      `transcribe(fileId, { lang?, file }) → { text, provider }`. A real adapter is plugged in by the
 *                    installation's configuration and obeys guardrail 4 of [[ai-layer]] (audio leaves only with the tenant's
 *                    consent) — none exists yet, and nothing here reaches the network.
 *   FakeTranscriber  a placeholder text from the file's name and duration: one file → one text, always.
 *   transcribeFile   reads the file in the caller's rights (audio/video only), transcribes it and stores the text with the
 *                    core command `core.file.setTranscript` (source `ai`) — searchable, undoable like any command. A person
 *                    corrects it with the same command (source `ui`), which marks it `manual`.
 *   the job        `core.file.transcribe` (M4, D40): an uploaded audio file is marked `transcribe_pending` in the upload's
 *                  own transaction (with the recorder's length), and the commit puts `{ tenantId, fileId }` into the pg-boss queue of that name (retries with
 *                  backoff) — `transcribePending` runs it in the uploader's rights; the text reaches every reader live, by sync.
 *                  Durable: a run lost to a restart (committed, never queued) is picked up by the sweep, the core job
 *                  `file.transcribe` (every minute, files pending for over a minute). Idempotent: the first transcript
 *                  written clears the mark, and the job's write goes through only while it is still set — its author's own
 *                  text is never overwritten.
 */
import { fakeAi } from './providers.ts';
import { as, CORE_ROLE } from '../db.ts';
import { KolesError, type Kernel } from '../kernel.ts';
import { SYSTEM_ACTOR_ID } from '../system.ts';
import { readableFile, TRANSCRIPT_MAX } from '../files.ts';

/** What a transcriber knows of the file besides its id. */
export interface TranscribeFile {
  name: string;
  mime: string;
  size: number;
  /** When the recorder knows it; otherwise it is estimated from the size. */
  durationMs?: number;
}

export interface Transcriber {
  /** `fake`, or the adapter's name — stored with the transcript (`transcriptBy`). */
  readonly name: string;
  transcribe(fileId: string, opts: { lang?: string; file: TranscribeFile }): Promise<{ text: string; provider: string }>;
}

/** Compressed voice (Opus in WebM/Ogg) runs at ~32 kbit/s: 4 000 bytes a second is the estimate without a duration. */
const BYTES_PER_SECOND = 4000;

export const durationOf = (f: TranscribeFile) => Math.max(1, Math.round((f.durationMs ?? (f.size / BYTES_PER_SECOND) * 1000) / 1000));
const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

/** For tests: a deterministic placeholder the author replaces with what was said. No model, no network. */
export class FakeTranscriber implements Transcriber {
  readonly name = 'fake';

  async transcribe(_fileId: string, opts: { lang?: string; file: TranscribeFile }): Promise<{ text: string; provider: string }> {
    const d = clock(durationOf(opts.file));
    const text = /^ru\b/i.test(opts.lang ?? '')
      ? `Голосовое «${opts.file.name}», ${d}. Автоматическая расшифровка недоступна — это заготовка: исправьте текст на то, что было сказано.`
      : `Voice note “${opts.file.name}”, ${d}. Automatic transcription is not connected — this is a placeholder: edit it to what was said.`;
    return { text, provider: this.name };
  }
}

/**
 * The transcriber of this installation. There is no real adapter yet (ADR 0018 §4, Q3), so normally null: recordings get no
 * automatic text and their author may write one. The fake only when a development server asks for it (KOLES_AI_FAKE=1).
 */
export function pickTranscriber(env: Record<string, string | undefined> = process.env): Transcriber | null {
  return fakeAi(env) ? new FakeTranscriber() : null;
}

const AUDIO = /^(audio|video)\//;

export interface TranscribeRequest {
  tenantId: string;
  actorId: string;
  fileId: string;
  lang?: string;
  durationMs?: number;
  /** The job's run: store the text only while the file still waits for one (`transcribe_pending`). */
  onlyPending?: boolean;
}

/** Transcribe a file the caller reads and store the text on it (`core.file.setTranscript`, source `ai`). */
export async function transcribeFile(k: Kernel, t: Transcriber, req: TranscribeRequest): Promise<{ id: string; text: string; provider: string; written: boolean }> {
  const f = await readableFile(k, req.tenantId, req.actorId, req.fileId);
  if (!AUDIO.test(f.mime)) throw new KolesError('bad_input', 'only audio and video files are transcribed');
  const out = await t.transcribe(req.fileId, { lang: req.lang, file: { name: f.name, mime: f.mime, size: f.size, durationMs: req.durationMs } });
  const text = out.text.slice(0, TRANSCRIPT_MAX);
  const r = await k.execute({
    tenantId: req.tenantId,
    actorId: req.actorId,
    source: 'ai',
    command: 'core.file.setTranscript',
    input: { id: req.fileId, transcript: text, transcriptBy: out.provider, ...(req.onlyPending ? { ifPending: true } : {}) },
  });
  return { id: req.fileId, text, provider: out.provider, written: !(r.result as { skipped?: boolean } | null)?.skipped };
}

export { TRANSCRIBED_ON_UPLOAD } from '../files.ts';
/** The pg-boss queue of the transcription job. */
export const TRANSCRIBE_QUEUE = 'core.file.transcribe';
/** A pending recording older than this is the sweep's (the queue takes it within milliseconds when all is well). */
export const SWEEP_AFTER_MS = 60_000;
/** Recordings one sweep takes per space. */
export const SWEEP_BATCH = 20;

/** One run of the job: a file of a space (its length, the recorder's measure, is stored with it — `core.file.duration_ms`). */
export interface TranscribeJob {
  tenantId: string;
  fileId: string;
}

/** Refusals that no retry changes: the file or its parent is gone, the uploader left, the type is not audio. */
const FINAL: ReadonlySet<string> = new Set(['not_found', 'forbidden', 'bad_input', 'not_a_member']);

/**
 * Run the job for one file: skipped unless it still waits for its transcript (a repeat, a text its author wrote); the
 * transcriber's text is stored only while the mark is set (`ifPending`). A refusal no retry can change clears the mark; any
 * other failure throws — the queue retries it, the sweep takes it later.
 */
export async function transcribePending(k: Kernel, t: Transcriber, job: TranscribeJob): Promise<'done' | 'skipped'> {
  const f = await k.db.tx(job.tenantId, SYSTEM_ACTOR_ID, async (tx) => {
    await as(tx, CORE_ROLE);
    return (await tx.query(`select owner_id, transcribe_pending, deleted_at, duration_ms from core.file where id = $1 and tenant_id = $2`, [job.fileId, job.tenantId])).rows[0] as
      | { owner_id: string; transcribe_pending: boolean; deleted_at: string | null; duration_ms: number | null }
      | undefined;
  });
  if (!f?.transcribe_pending || f.deleted_at) return 'skipped';
  try {
    const r = await transcribeFile(k, t, { tenantId: job.tenantId, actorId: f.owner_id, fileId: job.fileId, durationMs: f.duration_ms ?? undefined, onlyPending: true });
    return r.written ? 'done' : 'skipped';
  } catch (e) {
    if (!(e instanceof KolesError) || !FINAL.has(e.code)) throw e;
    await k.db.tx(job.tenantId, SYSTEM_ACTOR_ID, async (tx) => {
      await as(tx, CORE_ROLE);
      await tx.query(`update core.file set transcribe_pending = false where id = $1`, [job.fileId]);
    });
    return 'skipped';
  }
}

/** Spaces with a recording that waited too long for its queued run (the sweep's work; the system role reads these columns, 0032). */
export async function spacesToTranscribe(k: Kernel, now = new Date()): Promise<string[]> {
  return k.db.systemTx(async (tx) => {
    const rows = (await tx.query(`select distinct tenant_id from core.file where transcribe_pending and deleted_at is null and created_at < $1`, [new Date(now.getTime() - SWEEP_AFTER_MS)])).rows;
    return rows.map((r) => r.tenant_id as string);
  });
}

/** The sweep in one space: the oldest waiting recordings, each on its own (one failure does not stop the rest). */
export async function transcribeSweep(k: Kernel, t: Transcriber, tenantId: string, now = new Date()): Promise<{ done: number; skipped: number; failed: number }> {
  const ids = await k.db.tx(tenantId, SYSTEM_ACTOR_ID, async (tx) => {
    await as(tx, CORE_ROLE);
    const rows = (
      await tx.query(`select id from core.file where tenant_id = $1 and transcribe_pending and deleted_at is null and created_at < $2 order by created_at limit $3`, [
        tenantId,
        new Date(now.getTime() - SWEEP_AFTER_MS),
        SWEEP_BATCH,
      ])
    ).rows;
    return rows.map((r) => r.id as string);
  });
  const out = { done: 0, skipped: 0, failed: 0 };
  for (const fileId of ids) {
    try {
      out[await transcribePending(k, t, { tenantId, fileId })]++;
    } catch (e) {
      out.failed++;
      console.error(`[transcribe] sweep: file ${fileId} in ${tenantId}: ${(e as Error).message}`);
    }
  }
  return out;
}
