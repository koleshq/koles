/**
 * `<Attachments entityId>` — the files attached to any entity (ADR 0016 §1), for every module's views. The list comes from
 * the local store (`core.file` entities streamed by sync, so other people's uploads appear live); uploads go straight to
 * `POST /v1/files` (streamed, with progress); delete is the `core.file.delete` command with an undo (`core.file.restore`).
 * The limits are checked before sending a byte, so a too-large file never starts uploading; the server re-checks all.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { Icon, type IconName } from './icons.tsx';
import { useEntities, useEntity, useMe, useRun, useStore } from './react.tsx';
import { ACCOUNT_HEADER, ApiError, SPACE_HEADER, type SyncStore } from './store.ts';

/** The `core.file` snapshot (mirrors the kernel's FileData). */
export interface FileData {
  parentId: string;
  parentType: string;
  parentModule: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
  ownerId: string;
  createdAt: string;
  /** Audio/video (ADR 0018 §4): the transcript and who wrote it — the transcriber (`fake`) or `manual` (its author, `core.file.setTranscript`). */
  transcript?: string;
  transcriptBy?: string;
  transcriptAt?: string;
}

export interface FileUsage {
  usedBytes: number;
  quotaBytes: number;
  maxBytes: number;
}

export const FILE_TYPE = 'core.file';

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 || Number.isInteger(v) ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** Link to a file: inline view (images, PDF) or `download`. The account pin keeps the tab's account when several are signed in. */
export function fileUrl(store: SyncStore, id: string, download = false) {
  return store.url(`/v1/files/${id}?${download ? 'download=1&' : ''}account=${encodeURIComponent(store.session.accountId)}`);
}

/**
 * Streams one file to the server with progress. Resolves with the new file id; rejects with an ApiError (code `network` offline).
 * `extra` — more of the upload's query (a voice message's `durationMs`, D40).
 */
export function uploadFile(store: SyncStore, parentId: string, file: File, onProgress: (loaded: number) => void, extra: Record<string, string> = {}): { done: Promise<{ id: string }>; abort: () => void } {
  const xhr = new XMLHttpRequest();
  let stopWaiting: (() => void) | undefined;
  const done = new Promise<{ id: string }>((resolve, reject) => {
    const send = () => {
      stopWaiting = undefined;
      sendFile(resolve, reject);
    };
    // The parent may still be on its way to the server (a note created a moment ago, or offline): the server would answer
    // “no longer available”. The bytes go once the parent's queued commands are accepted; cancel works meanwhile.
    if (!store.isUnsent(parentId)) return send();
    const off = store.subscribe(() => {
      if (store.isUnsent(parentId)) return;
      off();
      send();
    });
    stopWaiting = () => {
      off();
      reject(new ApiError(0, 'aborted', 'cancelled'));
    };
  });
  return {
    done,
    abort: () => {
      stopWaiting?.();
      xhr.abort();
    },
  };

  function sendFile(resolve: (v: { id: string }) => void, reject: (e: unknown) => void) {
    const more = Object.entries(extra).map(([k, v]) => `&${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('');
    xhr.open('POST', store.url(`/v1/files?parent=${encodeURIComponent(parentId)}&name=${encodeURIComponent(file.name)}${more}`));
    xhr.withCredentials = true;
    xhr.setRequestHeader(SPACE_HEADER, store.session.space);
    xhr.setRequestHeader(ACCOUNT_HEADER, store.session.accountId);
    xhr.setRequestHeader('x-koles-source', 'ui');
    xhr.setRequestHeader('idempotency-key', crypto.randomUUID());
    xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
    xhr.upload.addEventListener('progress', (e) => onProgress(e.loaded));
    xhr.addEventListener('load', () => {
      let body: { id?: string; error?: { code?: string; message?: string; details?: unknown } } = {};
      try {
        body = JSON.parse(xhr.responseText) as typeof body;
      } catch {
        /* not JSON: keep the status */
      }
      if (xhr.status === 201 && body.id) resolve({ id: body.id });
      else reject(new ApiError(xhr.status, body.error?.code ?? `http_${xhr.status}`, body.error?.message ?? `HTTP ${xhr.status}`, body.error?.details));
    });
    xhr.addEventListener('error', () => reject(new ApiError(0, 'network', 'the upload was interrupted')));
    xhr.addEventListener('abort', () => reject(new ApiError(0, 'aborted', 'cancelled')));
    xhr.send(file);
  }
}

interface Upload {
  key: string;
  name: string;
  size: number;
  loaded: number;
  /** Set once the server registered it; the row gives way to the synced entity. */
  id?: string;
  error?: string;
  abort?: () => void;
}

/** A refusal in words a person can act on. */
function explain(e: unknown, name: string, usage: FileUsage | null): string {
  const code = e instanceof ApiError ? e.code : 'network';
  const details = (e instanceof ApiError ? e.details : undefined) as (Partial<FileUsage> & { size?: number; keptBytes?: number }) | undefined;
  if (code === 'file_too_large') return `“${name}” is too large: one file can be up to ${formatBytes(details?.maxBytes ?? usage?.maxBytes ?? 0)}.`;
  if (code === 'quota_exceeded') {
    const used = details?.usedBytes ?? usage?.usedBytes ?? 0;
    const quota = details?.quotaBytes ?? usage?.quotaBytes ?? 0;
    if (used + (details?.size ?? 0) <= quota && details?.keptBytes) return `Not enough space for “${name}”: files deleted in the last 30 days still take ${formatBytes(details.keptBytes)}. Try again when they expire.`;
    return `Not enough space for “${name}”: this space uses ${formatBytes(used)} of ${formatBytes(quota)}. Delete some files first.`;
  }
  if (code === 'forbidden') return `You can’t add files here.`;
  if (code === 'not_found') return `This item is no longer available.`;
  if (code === 'network') return `“${name}” did not upload — check the connection and try again.`;
  if (code === 'aborted') return `“${name}”: upload cancelled.`;
  return `“${name}” did not upload: ${e instanceof Error ? e.message : 'unknown error'}.`;
}

const ICON: Array<[RegExp, IconName]> = [
  [/^image\//, 'fileImage'],
  [/pdf$/, 'fileText'],
  [/^(video|audio)\//, 'fileMedia'],
  [/(zip|compressed|tar|gzip|7z|rar)/, 'fileArchive'],
  [/(sheet|excel|csv)/, 'fileSheet'],
  [/(word|document|text)/, 'fileText'],
];
const iconOf = (mime: string): IconName => ICON.find(([re]) => re.test(mime))?.[1] ?? 'file';

/**
 * Files of one entity. `readOnly` hides upload and delete; by default they show when the caller may run the parent's
 * `<type>.update` command (the edit right the server checks — it re-checks every call anyway).
 */
export function Attachments(p: AttachmentsProps) {
  // a public demo has no files at all (ADR 0029)
  return useMe().demo ? null : <EntityFiles {...p} />;
}

interface AttachmentsProps {
  entityId: string;
  readOnly?: boolean;
  className?: string;
}

function EntityFiles({ entityId, readOnly, className = '' }: AttachmentsProps) {
  const store = useStore();
  const me = useMe();
  const run = useRun();
  const parent = useEntity(entityId);
  const all = useEntities<FileData>(FILE_TYPE);
  const files = useMemo(() => all.filter((f) => f.data.parentId === entityId).toSorted((a, b) => a.data.createdAt.localeCompare(b.data.createdAt)), [all, entityId]);
  const canEdit = readOnly === undefined ? !!parent && me.commands.some((c) => c.name === `${parent.type}.update`) : !readOnly;
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [usage, setUsage] = useState<FileUsage | null>(null);
  const [over, setOver] = useState(false);
  const [undo, setUndo] = useState<{ id: string; name: string } | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const refreshUsage = useCallback(() => {
    store
      .http<FileUsage>('GET', '/v1/files/usage')
      .then(setUsage)
      .catch(() => {});
  }, [store]);
  useEffect(refreshUsage, [refreshUsage]);

  // The undo offer lasts a few seconds, like any toast.
  useEffect(() => {
    const t = undo ? setTimeout(() => setUndo(null), 8000) : undefined;
    return () => clearTimeout(t);
  }, [undo]);

  const patch = (key: string, p: Partial<Upload>) => setUploads((u) => u.map((x) => (x.key === key ? { ...x, ...p } : x)));

  const add = (list: FileList | File[]) => {
    let used = usage?.usedBytes ?? 0;
    for (const file of Array.from(list)) {
      const key = crypto.randomUUID();
      const row: Upload = { key, name: file.name, size: file.size, loaded: 0 };
      // Refused locally with the same words the server would use — nothing is sent.
      if (usage && file.size > usage.maxBytes) row.error = explain(new ApiError(413, 'file_too_large', '', usage), file.name, usage);
      else if (usage && used + file.size > usage.quotaBytes) row.error = explain(new ApiError(413, 'quota_exceeded', '', { ...usage, usedBytes: used }), file.name, usage);
      if (row.error) {
        setUploads((u) => [...u, row]);
        continue;
      }
      used += file.size;
      const up = uploadFile(store, entityId, file, (loaded) => patch(key, { loaded }));
      row.abort = up.abort;
      setUploads((u) => [...u, row]);
      up.done.then(
        ({ id }) => {
          patch(key, { id, loaded: file.size, abort: undefined });
          refreshUsage();
        },
        (e: unknown) => {
          patch(key, { error: explain(e, file.name, usage), abort: undefined });
          refreshUsage();
        },
      );
    }
  };

  // A finished upload is shown by its synced entity; its progress row goes for good as soon as that arrives
  // (so deleting the file later does not bring the finished progress row back).
  // (React's "adjust state while rendering" pattern: derived from the synced list, no effect round-trip.)
  if (uploads.some((u) => u.id && files.some((f) => f.id === u.id))) setUploads(uploads.filter((x) => !x.id || !files.some((f) => f.id === x.id)));
  const shown = uploads.filter((u) => !u.id || !files.some((f) => f.id === u.id));

  const remove = (id: string, name: string) => {
    run('core.file.delete', { id });
    setUndo({ id, name });
    setTimeout(refreshUsage, 300);
  };
  const restore = () => {
    if (!undo) return;
    run('core.file.restore', { id: undo.id });
    setUndo(null);
    setTimeout(refreshUsage, 300);
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    if (canEdit && e.dataTransfer.files.length) add(e.dataTransfer.files);
  };
  const onDragOver = (e: DragEvent) => {
    if (!canEdit || !e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    setOver(true);
  };

  return (
    <div
      data-testid="attachments"
      data-entity={entityId}
      onDragOver={onDragOver}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
      className={`rounded-md border text-sm ${over ? 'border-copper-400 bg-copper-50/60' : 'border-zinc-200 bg-white'} ${className}`}
    >
      <div className="flex items-center justify-between border-b border-zinc-100 px-3 py-1.5">
        <span className="text-xs font-medium text-zinc-500">
          Attachments{files.length ? ` · ${files.length}` : ''}
        </span>
        {canEdit && (
          <>
            <button type="button" data-testid="attachment-add" onClick={() => input.current?.click()} className="text-xs text-copper-600 hover:text-copper-800">
              <Icon name="plus" size={12} /> Add files
            </button>
            <input
              ref={input}
              data-testid="attachment-input"
              type="file"
              multiple
              hidden
              onChange={(e) => {
                if (e.target.files?.length) add(e.target.files);
                e.target.value = '';
              }}
            />
          </>
        )}
      </div>
      <ul>
        {files.map((f) => (
          <li key={f.id} data-testid="attachment-row" data-name={f.data.name} className="group flex items-center gap-2 px-3 py-1.5 hover:bg-zinc-50">
            <Icon name={iconOf(f.data.mime)} size={16} className="text-zinc-500" />
            <a href={fileUrl(store, f.id)} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate text-zinc-800 hover:text-copper-700 hover:underline" title={f.data.name}>
              {f.data.name}
            </a>
            <span className="shrink-0 text-xs text-zinc-400 tabular-nums">{formatBytes(f.data.size)}</span>
            <span className="hidden w-16 shrink-0 truncate text-xs text-zinc-400 sm:inline">{me.members.find((m) => m.id === f.data.ownerId)?.name ?? ''}</span>
            <a href={fileUrl(store, f.id, true)} download={f.data.name} data-testid="attachment-download" aria-label={`Download ${f.data.name}`} className="shrink-0 text-zinc-400 hover:text-copper-700">
              <Icon name="download" size={14} />
            </a>
            {canEdit && (
              <button type="button" data-testid="attachment-delete" aria-label={`Delete ${f.data.name}`} onClick={() => remove(f.id, f.data.name)} className="invisible shrink-0 text-zinc-400 group-hover:visible hover:text-red-600 focus:visible">
                <Icon name="x" size={14} />
              </button>
            )}
          </li>
        ))}
        {shown.map((u) => (
          <li key={u.key} data-testid={u.error ? 'attachment-error' : 'attachment-progress'} className="flex items-center gap-2 px-3 py-1.5">
            {u.error ? (
              <>
                <span className="min-w-0 flex-1 text-xs text-red-600">{u.error}</span>
                <button type="button" aria-label="Dismiss" onClick={() => setUploads((x) => x.filter((y) => y.key !== u.key))} className="shrink-0 text-zinc-400 hover:text-zinc-700">
                  <Icon name="x" size={14} />
                </button>
              </>
            ) : (
              <>
                <span className="min-w-0 flex-1 truncate text-zinc-500">{u.name}</span>
                <span className="h-1 w-24 shrink-0 overflow-hidden rounded bg-zinc-100">
                  <span className="block h-full bg-copper-500 transition-[width]" style={{ width: `${u.size ? Math.round((u.loaded / u.size) * 100) : 100}%` }} />
                </span>
                {u.abort && (
                  <button type="button" aria-label="Cancel upload" onClick={u.abort} className="shrink-0 text-xs text-zinc-400 hover:text-zinc-700">
                    <Icon name="x" size={14} />
                  </button>
                )}
              </>
            )}
          </li>
        ))}
        {!files.length && !shown.length && (
          <li className="px-3 py-2 text-xs text-zinc-400">{canEdit ? 'No files yet — drop files here or add them.' : 'No files.'}</li>
        )}
      </ul>
      {undo && (
        <div role="status" data-testid="attachment-toast" className="flex items-center gap-2 border-t border-zinc-100 bg-zinc-50 px-3 py-1.5 text-xs text-zinc-600">
          <span className="min-w-0 flex-1 truncate">Deleted “{undo.name}”</span>
          <button type="button" data-testid="attachment-undo" onClick={restore} className="font-medium text-copper-600 hover:text-copper-800">
            Undo
          </button>
        </div>
      )}
    </div>
  );
}
