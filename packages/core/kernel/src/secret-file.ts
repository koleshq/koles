import fs from 'node:fs';

/**
 * A secret of the environment: `NAME`, else the content of the file that `NAME_FILE` points at. The server and `kolesctl doctor`
 * both read it here, so a check inside the container sees what the server sees. An empty NAME counts as unset. A file that
 * cannot be read, or is empty, is an error that names the variable and never quotes the content.
 */
export function secretFrom(env: Record<string, string | undefined>, name: 'KOLES_AUTH_SECRET' | 'KOLES_PG_PASSWORD'): string | undefined {
  const value = env[name];
  const file = env[`${name}_FILE`]?.trim();
  if (value?.trim() || !file) return value;
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8').replace(/[\r\n]+$/, '');
  } catch (e) {
    throw new Error(`${name}_FILE: cannot read ${file} (${(e as NodeJS.ErrnoException).code ?? 'error'})`, { cause: e });
  }
  if (!text.trim()) throw new Error(`${name}_FILE: ${file} is empty`);
  return text;
}
