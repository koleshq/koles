/**
 * What an import found and what became of it. Every thing is counted once: found = imported + already here + lost, and each
 * lost one is listed with the reason. A dry run fills the same report. Ids and reasons only — never the text of a message.
 */
export interface Loss {
  kind: string;
  id: string;
  reason: string;
}
export interface Count {
  found: number;
  imported: number;
  already: number;
  lost: number;
}

/** The reasons, with how many things each took. */
const why = (title: string, list: readonly Loss[]) => {
  const n = new Map<string, number>();
  for (const l of list) n.set(`${l.kind}: ${l.reason}`, (n.get(`${l.kind}: ${l.reason}`) ?? 0) + 1);
  const top = [...n].toSorted((a, b) => b[1] - a[1]);
  return top.length ? ['', title, ...top.slice(0, 25).map(([r, c]) => `  ${String(c).padStart(6)}  ${r}`), ...(top.length > 25 ? [`  … and ${top.length - 25} more reasons in the report file`] : [])] : [];
};

export class Report {
  readonly source: string;
  readonly dryRun: boolean;
  readonly counts: Record<string, Count> = {};
  readonly losses: Loss[] = [];
  /** Imported, but not as it was. */
  readonly changed: Loss[] = [];
  readonly notes: string[] = [];

  constructor(source: string, dryRun: boolean) {
    this.source = source;
    this.dryRun = dryRun;
  }

  #of(kind: string): Count {
    return (this.counts[kind] ??= { found: 0, imported: 0, already: 0, lost: 0 });
  }
  done(kind: string, as: 'imported' | 'already', n = 1) {
    if (!n) return;
    const c = this.#of(kind);
    c.found += n;
    c[as] += n;
  }
  lost(kind: string, id: string, reason: string) {
    const c = this.#of(kind);
    c.found++;
    c.lost++;
    this.losses.push({ kind, id, reason });
  }
  change(kind: string, id: string, reason: string) {
    this.changed.push({ kind, id, reason });
  }
  note(line: string) {
    if (!this.notes.includes(line)) this.notes.push(line);
  }

  toJSON() {
    return { source: this.source, dryRun: this.dryRun, counts: this.counts, losses: this.losses, changed: this.changed, notes: this.notes };
  }

  /** For the terminal: the table, then the reasons with how many each took. */
  text(): string {
    const head = ['', 'found', this.dryRun ? 'to import' : 'imported', 'already', 'lost'];
    const table = [head, ...Object.entries(this.counts).map(([k, c]) => [k, c.found, c.imported, c.already, c.lost].map(String))];
    const wide = head.map((_, i) => Math.max(...table.map((r) => r[i]!.length)));
    const lines = table.map((r) => r.map((v, i) => (i ? v.padStart(wide[i]!) : v.padEnd(wide[i]!))).join('  ').trimEnd());
    return [...lines, ...why('Not imported:', this.losses), ...why('Imported, but changed:', this.changed), ...(this.notes.length ? ['', ...this.notes.map((n) => `Note: ${n}`)] : [])].join('\n');
  }
}
