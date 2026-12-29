/**
 * A voice message in a feed (M4, D40; prototype `VoicePlayer`, mod-messenger-ux «Голосовые»: плеер + расшифровка под ним):
 * the recording is a `core.file` (audio/webm) of the message. The player reads it once in the reader's rights (the file's
 * link), decodes it for its real length and waveform (a MediaRecorder's WebM carries no duration), and plays it: play /
 * pause, a click on the waveform seeks, 1× / 1.5× / 2×. Under it — the transcript (open by default, folds): the core's
 * `Transcriber` writes it right after the upload (if the server has one, Q3) and it arrives live; until then “Transcribing…”.
 * Its author corrects it by hand (`core.file.setTranscript` — marked as edited, undoable); the transcript is what search,
 * the catch-up and the AI read (ADR 0018 §4).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon, fileUrl, useMe, useStore, useUndoToast, type FileEntity } from '@koles/client';

export const isVoice = (f: { data: { mime: string } }) => f.data.mime.startsWith('audio/');

const BARS = 48;
/** How long an upload may wait for its transcript before the player stops saying “Transcribing…”. */
const TRANSCRIBING_MS = 120_000;
const SPEEDS = [1, 1.5, 2] as const;

export const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/** A stand-in waveform until the recording is decoded — steady for one file. */
export function placeholderBars(id: string, n = BARS): number[] {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619) >>> 0;
  return Array.from({ length: n }, (_, i) => 0.25 + 0.55 * Math.abs(Math.sin(i * 0.7 + (h % 97))));
}

/** The waveform of decoded samples: `n` bars, the loudest one full height. */
export function barsOf(samples: Float32Array, n = BARS): number[] {
  if (!samples.length) return Array.from({ length: n }, () => 0.15);
  const step = Math.max(1, Math.floor(samples.length / n));
  const out: number[] = [];
  for (let b = 0; b < n; b++) {
    let sum = 0;
    const from = b * step;
    const to = Math.min(samples.length, from + step);
    for (let i = from; i < to; i++) sum += samples[i]! * samples[i]!;
    out.push(Math.sqrt(sum / Math.max(1, to - from)));
  }
  const max = Math.max(...out, 1e-6);
  return out.map((v) => Math.max(0.12, v / max));
}

interface Decoded {
  url: string;
  duration: number;
  bars: number[];
}

/** Read the recording once (the reader's rights: the file's own link) and decode it. */
function useRecording(f: FileEntity): { data: Decoded | null; error: string | null } {
  const store = useStore();
  const [state, setState] = useState<{ data: Decoded | null; error: string | null }>({ data: null, error: null });
  useEffect(() => {
    const ac = new AbortController();
    let url: string | null = null;
    (async () => {
      const res = await fetch(fileUrl(store, f.id), { credentials: 'include', signal: ac.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = await res.arrayBuffer();
      url = URL.createObjectURL(new Blob([buf], { type: f.data.mime }));
      let duration = 0;
      let bars = placeholderBars(f.id);
      try {
        const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        const ctx = new Ctx();
        const audio = await ctx.decodeAudioData(buf.slice(0));
        void ctx.close();
        duration = audio.duration;
        bars = barsOf(audio.getChannelData(0));
      } catch {
        /* not decodable here: the element's own duration, the stand-in waveform */
      }
      if (!ac.signal.aborted) setState({ data: { url, duration, bars }, error: null });
    })().catch((e: unknown) => {
      if (!ac.signal.aborted) setState({ data: null, error: (e as Error).message });
    });
    return () => {
      ac.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [store, f.id, f.data.mime]);
  return state;
}

export function VoicePlayer({ file: f, readOnly }: { file: FileEntity; readOnly?: boolean }) {
  const { data, error } = useRecording(f);
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [pos, setPos] = useState(0);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1);
  const [elementDuration, setElementDuration] = useState(0);
  const bars = data?.bars ?? placeholderBars(f.id);
  const duration = data?.duration || elementDuration;

  useEffect(() => {
    if (!playing) return undefined;
    let raf = 0;
    const tick = () => {
      const a = audio.current;
      if (a) setPos(a.currentTime);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  useEffect(() => {
    if (audio.current) audio.current.playbackRate = speed;
  }, [speed, data]);

  const toggle = () => {
    const a = audio.current;
    if (!a || !data) return;
    if (a.paused) void a.play().then(() => setPlaying(true), () => setPlaying(false));
    else a.pause();
  };
  const seek = (fraction: number) => {
    const a = audio.current;
    if (!a || !duration) return;
    a.currentTime = Math.max(0, Math.min(duration, fraction * duration));
    setPos(a.currentTime);
  };
  const progress = duration ? pos / duration : 0;

  return (
    <div className="max-w-[520px]" data-testid="voice" data-file={f.id} data-duration={duration ? duration.toFixed(1) : undefined}>
      <div className="flex items-center gap-2.5 rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1.5">
        <button
          type="button"
          onClick={toggle}
          disabled={!data}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent text-[11px] text-on-accent hover:bg-accent-hover disabled:bg-zinc-300"
          aria-label={playing ? 'Pause' : 'Play voice message'}
          data-testid="voice-play"
          data-playing={playing || undefined}
        >
          <Icon name={playing ? 'pause' : 'play'} size={13} filled />
        </button>
        <div
          role="slider"
          tabIndex={0}
          aria-label="Position"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(pos)}
          className="flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-[2px]"
          data-testid="voice-wave"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            seek((e.clientX - r.left) / r.width);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault();
              seek((pos + (e.key === 'ArrowRight' ? 5 : -5)) / (duration || 1));
            } else if (e.key === ' ' || e.key === 'Enter') {
              e.preventDefault();
              toggle();
            }
          }}
        >
          {bars.map((b, i) => (
            <span key={i} className={`w-[3px] flex-1 rounded-full ${(i + 0.5) / bars.length <= progress ? 'bg-copper-600' : 'bg-zinc-300'}`} style={{ height: `${Math.round(b * 100)}%` }} />
          ))}
        </div>
        <span className="w-10 shrink-0 text-right text-[11.5px] text-zinc-500 tabular-nums" data-testid="voice-time">
          {duration ? clock(playing || pos ? pos : duration) : '–:––'}
        </span>
        <button
          type="button"
          onClick={() => setSpeed((s) => SPEEDS[(SPEEDS.indexOf(s) + 1) % SPEEDS.length]!)}
          className="h-6 shrink-0 rounded px-1.5 text-[11.5px] font-medium text-zinc-600 tabular-nums hover:bg-zinc-200"
          title="Playback speed"
          data-testid="voice-speed"
        >
          {speed}×
        </button>
        {data && (
          <audio
            ref={audio}
            src={data.url}
            preload="auto"
            onEnded={() => {
              setPlaying(false);
              setPos(0);
            }}
            onPause={() => setPlaying(false)}
            onLoadedMetadata={(e) => Number.isFinite(e.currentTarget.duration) && setElementDuration(e.currentTarget.duration)}
          />
        )}
      </div>
      {error && (
        <div className="mt-0.5 text-[12px] text-red-600" role="alert">
          Couldn’t load the recording ({error}).
        </div>
      )}
      <Transcript file={f} readOnly={readOnly} />
    </div>
  );
}

/** The transcript under the player: fake / the author's own; the author edits it (`core.file.setTranscript`). */
export function Transcript({ file: f, readOnly }: { file: FileEntity; readOnly?: boolean }) {
  const me = useMe();
  const store = useStore();
  const undo = useUndoToast();
  const [open, setOpen] = useState(true);
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shownAt] = useState(() => Date.now());
  const text = f.data.transcript;
  const mine = f.data.ownerId === me.account.id && !readOnly;
  const waiting = !text && me.ai?.transcripts !== false && shownAt - Date.parse(f.data.createdAt) < TRANSCRIBING_MS;
  const by = useMemo(() => (f.data.transcriptBy === 'manual' ? 'Edited by the author' : f.data.transcriptBy ? `Automatic transcript · ${f.data.transcriptBy}` : ''), [f.data.transcriptBy]);

  const save = () => {
    if (editing === null) return;
    const next = editing.trim();
    if (next === (text ?? '')) return setEditing(null);
    setError(null);
    const h = store.runBatch([{ command: 'core.file.setTranscript', input: { id: f.id, transcript: next || null } }]);
    if (undo) undo.show(h.txId, next ? 'Transcript updated' : 'Transcript cleared', h);
    h.then(
      () => setEditing(null),
      (e: unknown) => setError((e as Error).message),
    );
  };

  return (
    <div className="mt-1" data-testid="voice-transcript-box">
      <div className="flex items-center gap-2 text-[12px] text-zinc-500">
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="inline-flex items-center gap-1 hover:text-zinc-900" data-testid="voice-transcript-toggle">
          <Icon name="text" size={13} /> Transcript <Icon name={open ? 'chevronUp' : 'chevronDown'} size={12} />
        </button>
        {open && text && by && (
          <span className="text-[11px] text-zinc-400" data-testid="voice-transcript-by" data-by={f.data.transcriptBy}>
            {f.data.transcriptBy !== 'manual' && <Icon name="ai" size={12} />}
            {by}
          </span>
        )}
        {open && mine && editing === null && (
          <button type="button" onClick={() => setEditing(text ?? '')} className="text-[11.5px] text-copper-700 hover:underline" data-testid="voice-transcript-edit">
            {text ? 'Edit' : 'Write it'}
          </button>
        )}
      </div>
      {open &&
        (editing !== null ? (
          <div className="mt-1">
            <textarea
              value={editing}
              onChange={(e) => setEditing(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setEditing(null);
                } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  save();
                }
              }}
              autoFocus
              rows={3}
              aria-label="Transcript"
              className="block w-full max-w-[520px] resize-y rounded-md border border-copper-400 px-2 py-1.5 text-[13px] leading-relaxed outline-none"
              data-testid="voice-transcript-input"
            />
            {error && (
              <div className="text-[12px] text-red-600" role="alert">
                {error}
              </div>
            )}
            <div className="mt-1 flex items-center gap-2 text-[11.5px] text-zinc-500">
              <span>⌘Enter to save · Esc to cancel</span>
              <button type="button" onClick={() => setEditing(null)} className="rounded px-1.5 py-0.5 hover:bg-zinc-100">
                Cancel
              </button>
              <button type="button" onClick={save} className="rounded bg-primary px-2 py-0.5 font-medium text-on-primary" data-testid="voice-transcript-save">
                Save
              </button>
            </div>
          </div>
        ) : text ? (
          <p className="mt-0.5 max-w-[520px] border-l-2 border-zinc-200 pl-2.5 text-[13px] leading-relaxed whitespace-pre-wrap text-zinc-600" data-testid="voice-transcript">
            {text}
          </p>
        ) : (
          <p className="mt-0.5 border-l-2 border-zinc-200 pl-2.5 text-[12.5px] text-zinc-400" data-testid="voice-transcript-pending">
            {waiting ? 'Transcribing…' : 'No transcript yet.'}
          </p>
        ))}
    </div>
  );
}
