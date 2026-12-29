/**
 * Reads a zip somebody gives us: an export can be gigabytes, so entries are read one by one from the file, never unpacked to
 * disk (a name like `../../etc/passwd` stays a name). Sizes come from an untrusted file: what an entry unfolds to is bounded.
 */
import fs from 'node:fs';
import { crc32, createInflateRaw, inflateRawSync } from 'node:zlib';
import { Fail } from '../run.ts';

/** One JSON file of an export; Slack writes a file a day per channel. */
const TEXT_MAX = 512 * 1024 * 1024;
const ENTRIES_MAX = 5_000_000;

export interface Entry {
  name: string;
  size: number;
}
interface Found extends Entry {
  method: number;
  packed: number;
  at: number;
  crc: number;
  locked: boolean;
}

export class Zip {
  readonly #fd: number;
  readonly #size: number;
  readonly #entries = new Map<string, Found>();

  constructor(file: string) {
    try {
      this.#fd = fs.openSync(file, 'r');
    } catch (e) {
      throw new Fail(`${file} cannot be read: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
    }
    this.#size = fs.fstatSync(this.#fd).size;
    try {
      this.#directory();
    } catch (e) {
      this.close();
      if (e instanceof Fail) throw e;
      throw new Fail(`${file} is not a zip that can be read`);
    }
  }

  close() {
    fs.closeSync(this.#fd);
  }

  #read(at: number, length: number): Buffer {
    if (at < 0 || length < 0 || at + length > this.#size) throw new Fail('the zip is cut short or damaged: download it again');
    const b = Buffer.alloc(length);
    for (let n = 0; n < length; ) {
      const got = fs.readSync(this.#fd, b, n, length - n, at + n);
      if (!got) throw new Fail('the zip is cut short or damaged: download it again');
      n += got;
    }
    return b;
  }

  #directory() {
    const tail = this.#read(Math.max(0, this.#size - 65_557), Math.min(this.#size, 65_557));
    const end = tail.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
    if (end < 0) throw new Fail('this is not a zip');
    let count = tail.readUInt16LE(end + 10);
    let length = tail.readUInt32LE(end + 12);
    let at = tail.readUInt32LE(end + 16);
    // over 65 535 entries or 4 GB: the numbers are in the zip64 record
    if (count === 0xffff || length === 0xffffffff || at === 0xffffffff) {
      const locator = end - 20;
      if (locator < 0 || tail.readUInt32LE(locator) !== 0x07064b50) throw new Fail('the zip is damaged: its directory was not found');
      const z = this.#read(Number(tail.readBigUInt64LE(locator + 8)), 56);
      count = Number(z.readBigUInt64LE(32));
      length = Number(z.readBigUInt64LE(40));
      at = Number(z.readBigUInt64LE(48));
    }
    if (count > ENTRIES_MAX || length > TEXT_MAX) throw new Fail('the zip has too many files');
    const d = this.#read(at, length);
    for (let i = 0, p = 0; i < count; i++) {
      if (d.readUInt32LE(p) !== 0x02014b50) throw new Fail('the zip is damaged: its directory is broken');
      const [names, extras, comments] = [d.readUInt16LE(p + 28), d.readUInt16LE(p + 30), d.readUInt16LE(p + 32)];
      const e: Found = {
        name: d.toString('utf8', p + 46, p + 46 + names),
        locked: !!(d.readUInt16LE(p + 8) & 1),
        method: d.readUInt16LE(p + 10),
        crc: d.readUInt32LE(p + 16),
        packed: d.readUInt32LE(p + 20),
        size: d.readUInt32LE(p + 24),
        at: d.readUInt32LE(p + 42),
      };
      for (let x = p + 46 + names, stop = x + extras; x + 4 <= stop; x += 4 + d.readUInt16LE(x + 2)) {
        if (d.readUInt16LE(x) !== 1) continue;
        let v = x + 4;
        const next = () => Number(d.readBigUInt64LE((v += 8) - 8));
        if (e.size === 0xffffffff) e.size = next();
        if (e.packed === 0xffffffff) e.packed = next();
        if (e.at === 0xffffffff) e.at = next();
      }
      p += 46 + names + extras + comments;
      if (!e.name.endsWith('/')) this.#entries.set(e.name, e);
    }
  }

  entries(): Entry[] {
    return [...this.#entries.values()];
  }
  has(name: string) {
    return this.#entries.has(name);
  }

  #open(name: string): { e: Found; from: number } {
    const e = this.#entries.get(name);
    if (!e) throw new Fail(`${name} is not in the zip`);
    if (e.locked) throw new Fail('the zip is encrypted: unpack it and pack it again without a password');
    if (e.method !== 0 && e.method !== 8) throw new Fail(`${name}: unknown compression`);
    const h = this.#read(e.at, 30);
    if (h.readUInt32LE(0) !== 0x04034b50) throw new Fail(`${name}: the zip is damaged`);
    return { e, from: e.at + 30 + h.readUInt16LE(26) + h.readUInt16LE(28) };
  }

  text(name: string): string {
    const { e, from } = this.#open(name);
    if (e.size > TEXT_MAX || e.packed > TEXT_MAX) throw new Fail(`${name} is too large`);
    const raw = this.#read(from, e.packed);
    let b: Buffer;
    try {
      b = e.method ? inflateRawSync(raw, { maxOutputLength: Math.max(e.size, 1) }) : raw;
    } catch {
      throw new Fail(`${name}: the zip is damaged`);
    }
    if (b.length !== e.size || crc32(b) !== e.crc) throw new Fail(`${name}: the zip is damaged (the checksum differs)`);
    return b.toString('utf8');
  }

  json(name: string): unknown {
    try {
      return JSON.parse(this.text(name));
    } catch (e) {
      if (e instanceof Fail) throw e;
      throw new Fail(`${name} is not JSON`);
    }
  }

  /** The bytes of a large entry, never more than it says it has. */
  async *stream(name: string): AsyncGenerator<Uint8Array> {
    const { e, from } = this.#open(name);
    if (from + e.packed > this.#size) throw new Fail(`${name}: the zip is damaged`);
    if (!e.packed) return;
    const raw = fs.createReadStream('', { fd: this.#fd, start: from, end: from + e.packed - 1, autoClose: false });
    const body = e.method ? raw.pipe(createInflateRaw()) : raw;
    let size = 0;
    let sum = 0;
    for await (const part of body as AsyncIterable<Buffer>) {
      if ((size += part.length) > e.size) throw new Error('it is larger than the zip says');
      sum = crc32(part, sum);
      yield part;
    }
    if (size !== e.size || sum !== e.crc) throw new Error('it is damaged in the zip');
  }
}
