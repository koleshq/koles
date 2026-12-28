/** Anyone can send an upgrade request before signing in, so no upgrade may take the process down: a bad target, a client that leaves. */
import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { until } from './harness.ts';

const FIXTURE = fileURLToPath(new URL('./fixtures/upgrade-server.ts', import.meta.url));

let child: ChildProcess;
let port: number;
let out: string;

beforeEach(async () => {
  out = '';
  child = spawn(process.execPath, [FIXTURE], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout!.on('data', (d: Buffer) => (out += d.toString()));
  child.stderr!.on('data', (d: Buffer) => (out += d.toString()));
  port = await until(async () => {
    if (child.exitCode !== null) throw new Error(`the server did not start:\n${out}`);
    return Number(/^port (\d+)$/m.exec(out)?.[1]);
  }, 20_000);
});
afterEach(() => void child.kill('SIGKILL'));

const upgrade = (target: string) =>
  [`GET ${target} HTTP/1.1`, 'Host: localhost', 'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', ''].join('\r\n');

/** Sends raw bytes and resolves with the status line of the answer ('' when the server just closes the connection). */
const statusOf = (raw: string) =>
  new Promise<string>((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(raw));
    s.setTimeout(5000, () => s.destroy(new Error('no answer')));
    s.once('data', (d) => {
      resolve(d.toString().split('\r\n')[0]!);
      s.destroy();
    });
    s.once('error', reject);
    s.once('close', () => resolve(''));
  });

async function alive() {
  // Past the slow session lookup: a late crash counts too.
  await new Promise((r) => setTimeout(r, 400));
  expect(child.exitCode, out).toBeNull();
  expect((await fetch(`http://127.0.0.1:${port}/v1/health`)).status).toBe(200);
}

describe('WebSocket upgrade before sign-in', () => {
  it('answers 400 to a target that is not a URL and stays up', async () => {
    for (const target of ['//', '///', '//[', '/\\', 'http://', 'http://[']) {
      const status = await statusOf(upgrade(target));
      await alive();
      expect(status, target).toBe('HTTP/1.1 400 Bad Request');
    }
  });

  it('stays up when the client resets the connection during the upgrade', async () => {
    const s = net.connect(port, '127.0.0.1', () => s.write(upgrade('/v1/ws?space=acme')));
    s.on('error', () => {});
    await until(async () => out.includes('lookup'));
    s.resetAndDestroy();
    await alive();
  });

  it('stays up when an open socket breaks the protocol or is reset', async () => {
    for (const end of [(s: net.Socket) => s.write(Buffer.from([0xff, 0xff, 0xff, 0xff])), (s: net.Socket) => s.resetAndDestroy()]) {
      const s = net.connect(port, '127.0.0.1', () => s.write(upgrade('/v1/ws?space=acme')));
      s.on('error', () => {});
      const first = await new Promise<string>((r) => s.once('data', (d) => r(d.toString())));
      expect(first).toMatch(/^HTTP\/1\.1 101 /);
      end(s);
      await alive();
      s.destroy();
    }
  });

  it('still upgrades a normal request', async () => {
    expect(await statusOf(upgrade('/v1/ws?space=acme'))).toBe('HTTP/1.1 101 Switching Protocols');
    await alive();
  });
});
