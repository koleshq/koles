/**
 * What the commands do to the world, in one place: they run programs (`docker compose`, `pg_dump`, `tar`) through `Run`, so
 * a dry run prints exactly what would be run, and the tests see it.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';

/** A problem with a message for the person at the terminal: printed without a stack. `code` 2 — the command was typed wrong. */
export class Fail extends Error {
  override name = 'Fail';
  readonly code: number;
  constructor(message: string, code = 1) {
    super(message);
    this.code = code;
  }
}

export interface Cmd {
  cmd: string;
  args: string[];
  /** Added to the environment. Passwords go here, never into `args`: those are visible to every user of the machine. */
  env?: Record<string, string>;
  /** Files standing in for stdin and stdout. */
  stdin?: string;
  stdout?: string;
  /** Show the program's own output (progress of a pull). */
  show?: boolean;
}
/** Answers what the program printed; throws `Fail` when it did not end well. */
export type Run = (c: Cmd) => Promise<string>;

/** The command as a person would type it. */
export const typed = (c: Cmd) =>
  [c.cmd, ...c.args].map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", `'\\''`)}'`)).join(' ') + (c.stdin ? ` < ${c.stdin}` : '') + (c.stdout ? ` > ${c.stdout}` : '');

export const run: Run = (c) =>
  new Promise((ok, no) => {
    const input = c.stdin ? fs.openSync(c.stdin, 'r') : 'ignore';
    const output = c.stdout ? fs.openSync(c.stdout, 'w', 0o600) : c.show ? 'inherit' : 'pipe';
    const done = () => [input, output].forEach((fd) => typeof fd === 'number' && fs.closeSync(fd));
    const p = spawn(c.cmd, c.args, { env: { ...process.env, ...c.env }, stdio: [input, output, c.show ? 'inherit' : 'pipe'] });
    let out = '';
    let err = '';
    p.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    p.stderr?.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-4000)));
    p.on('error', (e: NodeJS.ErrnoException) => {
      done();
      no(new Fail(e.code === 'ENOENT' ? `${c.cmd} was not found: install it, or check PATH` : e.message));
    });
    p.on('close', (code) => {
      done();
      if (code === 0) ok(out);
      else no(new Fail(`${[c.cmd, ...c.args.slice(0, 6)].join(' ')}… ended with code ${code}${err.trim() ? `\n${err.trim()}` : ''}`));
    });
  });
