/** RFC 4180: quoted fields with commas, quotes and line breaks. The first line names the columns. */
import { Fail } from '../run.ts';

export function parseCsv(text: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let i = text.startsWith('\uFEFF') ? 1 : 0;
  while (i < text.length) {
    let v = '';
    if (text[i] === '"') {
      for (i++; ; i++) {
        const q = text.indexOf('"', i);
        if (q < 0) throw new Fail(`the CSV is cut short: a quote opened in row ${rows.length + 1} is never closed`);
        v += text.slice(i, q);
        i = q + 1;
        if (text[i] !== '"') break;
        v += '"';
      }
    }
    const rest = /[^,\r\n]*/y;
    rest.lastIndex = i;
    v += rest.exec(text)![0];
    i = rest.lastIndex;
    row.push(v);
    if (text[i] === ',') {
      i++;
      if (i < text.length) continue;
      row.push('');
    }
    if (text[i] === '\r') i++;
    if (text[i] === '\n') i++;
    if (row.length > 1 || row[0]) rows.push(row);
    row = [];
  }
  const names = (rows.shift() ?? []).map((n) => n.trim());
  return rows.map((r) => Object.fromEntries(names.map((n, c) => [n, r[c] ?? ''])));
}
