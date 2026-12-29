/**
 * Recording a voice message (M4, D40; prototype `Composer` recording state): the composer's tool (`ComposerProps.tools`,
 * the core's point for a module's control — the core knows nothing of voice). 🎤 → the microphone (the browser asks once)
 * → `MediaRecorder` in audio/webm (Opus) with a live level meter and a timer; Stop sends, Cancel (or Esc) drops it. A
 * recording stops by itself and is sent at `VOICE_MAX_MS` (5 min); one shorter than `VOICE_MIN_MS` is a slip and is dropped.
 * Sent through the composer: a message without text and the recording as its `core.file` (the upload names its length, so
 * the transcript knows it) — the core transcribes it right after (`Transcriber`, if it has one) and the text arrives live.
 */
import { Icon } from '@koles/client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ComposerToolProps } from '@koles/client';
import { VOICE_MAX_MS, VOICE_MIN_MS } from '../shared.ts';
import { clock } from './voice-player.tsx';

type Phase = 'idle' | 'starting' | 'recording' | 'sending';
interface Recording {
  recorder: MediaRecorder;
  stream: MediaStream;
  chunks: Blob[];
  startedAt: number;
  /** Stop sends it (true) or drops it (false: Cancel, Esc, leaving the screen). */
  keep: boolean;
  audio?: AudioContext;
  analyser?: AnalyserNode;
}

/** Let the microphone go. */
function release(r: Recording) {
  for (const t of r.stream.getTracks()) t.stop();
  void r.audio?.close().catch(() => undefined);
}
const LEVELS = 40;

/** The recorder's type: WebM with Opus where the browser has it (Chrome, Firefox, Edge), else plain WebM. */
export function recordingType(isSupported: (t: string) => boolean = (t) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(t)): string {
  return isSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
}

/** Why recording cannot start, in words a person can act on. */
export function micError(e: unknown): string {
  const name = (e as { name?: string } | null)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'Microphone access is blocked — allow it for this site to record.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone found.';
  return `Couldn’t start recording: ${(e as Error)?.message ?? 'unknown error'}.`;
}

export function VoiceRecorder({ active, setActive, send, testId }: ComposerToolProps) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [levels, setLevels] = useState<number[]>([]);
  const [error, setError] = useState<string | null>(null);
  const rec = useRef<Recording | null>(null);
  const stopBtn = useRef<HTMLButtonElement>(null);
  /** Cancelled while the browser was still asking for the microphone. */
  const dropStart = useRef(false);

  // leaving the screen mid-recording drops it (and lets the microphone go)
  useEffect(
    () => () => {
      const r = rec.current;
      if (!r) return;
      r.keep = false;
      if (r.recorder.state !== 'inactive') r.recorder.stop();
      release(r);
    },
    [],
  );

  const finish = useCallback(async () => {
    const r = rec.current;
    rec.current = null;
    if (!r) return;
    release(r);
    const ms = Math.round(performance.now() - r.startedAt);
    if (!r.keep || ms < VOICE_MIN_MS) {
      setPhase('idle');
      setActive(false);
      return;
    }
    setPhase('sending');
    const file = new File(r.chunks, 'Voice message.webm', { type: 'audio/webm' });
    try {
      await send([file], { upload: { durationMs: String(ms) } });
    } catch (e) {
      setError(`Voice message not sent: ${(e as Error).message}`);
    }
    setPhase('idle');
    setActive(false);
  }, [send, setActive]);

  const stop = useCallback((keep: boolean) => {
    const r = rec.current;
    if (!r) {
      dropStart.current = true;
      return;
    }
    r.keep = keep;
    if (r.recorder.state !== 'inactive') r.recorder.stop();
  }, []);

  const start = async () => {
    setError(null);
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError('This browser can’t record audio.');
      return;
    }
    setActive(true);
    setPhase('starting');
    dropStart.current = false;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      setError(micError(e));
      setPhase('idle');
      setActive(false);
      return;
    }
    if (dropStart.current) {
      for (const t of stream.getTracks()) t.stop();
      setPhase('idle');
      setActive(false);
      return;
    }
    const recorder = new MediaRecorder(stream, { mimeType: recordingType(), audioBitsPerSecond: 32_000 });
    const r: Recording = { recorder, stream, chunks: [], startedAt: performance.now(), keep: true };
    try {
      // the level meter: the microphone's loudness, a bar every tick
      const audio = new AudioContext();
      const analyser = audio.createAnalyser();
      analyser.fftSize = 256;
      audio.createMediaStreamSource(stream).connect(analyser);
      r.audio = audio;
      r.analyser = analyser;
    } catch {
      /* no meter: the timer still runs */
    }
    recorder.ondataavailable = (e) => e.data.size && r.chunks.push(e.data);
    recorder.onstop = () => void finish();
    rec.current = r;
    recorder.start(250);
    setElapsed(0);
    setLevels([]);
    setPhase('recording');
  };

  // the timer and the meter; the limit sends it
  useEffect(() => {
    if (phase !== 'recording') return undefined;
    const buf = new Uint8Array(128);
    const id = window.setInterval(() => {
      const r = rec.current;
      if (!r) return;
      const ms = performance.now() - r.startedAt;
      setElapsed(ms);
      const analyser = r.analyser;
      let level = 0.2 + 0.3 * Math.abs(Math.sin(ms / 180));
      if (analyser) {
        analyser.getByteTimeDomainData(buf);
        let peak = 0;
        for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
        level = Math.max(0.12, Math.min(1, peak / 64));
      }
      setLevels((l) => [...l.slice(-(LEVELS - 1)), level]);
      if (ms >= VOICE_MAX_MS) stop(true);
    }, 100);
    stopBtn.current?.focus();
    return () => window.clearInterval(id);
  }, [phase, stop]);

  if (!active)
    return (
      <>
        <button
          type="button"
          title="Record a voice message"
          aria-label="Record a voice message"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void start()}
          className="flex h-6 min-w-6 items-center justify-center rounded px-1 text-[12px] text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
          data-testid={`${testId}-record`}
        >
          <Icon name="mic" size={15} />
        </button>
        {error && (
          <span className="ml-1 max-w-64 truncate text-[11.5px] text-red-600" role="alert" title={error} data-testid={`${testId}-record-error`}>
            {error}
          </span>
        )}
      </>
    );

  return (
    <div
      className="flex min-w-0 flex-1 items-center gap-3 px-1.5"
      data-testid={`${testId}-recording`}
      data-phase={phase}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          stop(false);
        }
      }}
    >
      {phase === 'sending' ? (
        <span className="flex-1 text-[13px] text-zinc-500">Sending the voice message…</span>
      ) : (
        <>
          <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-red-500" aria-hidden />
          <span className="text-[13px] font-medium">{phase === 'starting' ? 'Starting…' : 'Recording'}</span>
          <span className="text-[12px] text-zinc-500 tabular-nums" data-testid={`${testId}-record-time`} title={`At most ${clock(VOICE_MAX_MS / 1000)}`}>
            {clock(elapsed / 1000)} / {clock(VOICE_MAX_MS / 1000)}
          </span>
          <span className="flex h-5 min-w-0 flex-1 items-center gap-[2px] overflow-hidden" aria-hidden>
            {Array.from({ length: LEVELS }, (_, i) => {
              const v = levels[i - (LEVELS - levels.length)];
              return <span key={i} className="w-[3px] shrink-0 rounded-full bg-copper-500" style={{ height: `${Math.round((v ?? 0.12) * 100)}%`, opacity: v === undefined ? 0.25 : 1 }} />;
            })}
          </span>
          <button type="button" onClick={() => stop(false)} className="h-7 shrink-0 rounded-md px-2 text-[12.5px] text-zinc-500 hover:bg-zinc-100" data-testid={`${testId}-record-cancel`}>
            Cancel
          </button>
          <button
            ref={stopBtn}
            type="button"
            onClick={() => stop(true)}
            disabled={phase !== 'recording'}
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-primary px-2.5 text-[12.5px] font-medium text-on-primary hover:bg-primary-hover disabled:opacity-60"
            data-testid={`${testId}-record-stop`}
          >
            <Icon name="stop" size={11} filled /> Stop and send
          </button>
        </>
      )}
    </div>
  );
}
