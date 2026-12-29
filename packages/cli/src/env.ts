/** `.env` files: read as Node and Docker Compose read them, and changed without touching anything else in them. */
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { Fail } from './run.ts';

export type Env = Record<string, string | undefined>;

export function readEnv(file: string): Env {
  if (!fs.existsSync(file)) throw new Fail(`${file} does not exist`);
  return parseEnv(fs.readFileSync(file, 'utf8'));
}

/** Writes through a neighbour and a rename: a full disk leaves the old file whole. */
export function writeSecret(file: string, text: string) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}`);
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** The text of a `.env` with one plain value replaced, or added at the end. */
export function withValue(text: string, name: string, value: string): string {
  const line = new RegExp(`^${name}=.*$`, 'm');
  return line.test(text) ? text.replace(line, () => `${name}=${value}`) : `${text.replace(/\n*$/, '\n')}${name}=${value}\n`;
}
