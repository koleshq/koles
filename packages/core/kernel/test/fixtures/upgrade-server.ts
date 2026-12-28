/**
 * The real HTTP + WebSocket surface in a process of its own, for ws-upgrade.test.ts: a crash must be the crash of a server, not of
 * the test runner. No database — nobody is signed in, and the space lookup is slow so that a client can leave during the upgrade.
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createHttp, type Auth, type Kernel, type RealtimeHub } from '../../src/index.ts';

const LOOKUP_MS = 150;
/** The space lookup: the first thing an upgrade asks the database for. No such space. */
const systemTx = async () => {
  console.log('lookup');
  await new Promise((r) => setTimeout(r, LOOKUP_MS));
  return undefined;
};
const auth = { active: async () => null, device: async () => [] } as unknown as Auth;
const kernel = { db: { systemTx }, publicUrl: 'http://localhost', internalEnabled: false } as unknown as Kernel;

const server = createHttp(kernel, {} as RealtimeHub, { auth, ai: null }).listen(0, '127.0.0.1') as Server;
server.on('listening', () => console.log(`port ${(server.address() as AddressInfo).port}`));
