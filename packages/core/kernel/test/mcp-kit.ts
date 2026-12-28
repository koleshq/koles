/** MCP as an agent meets it: a token made through the web app's own endpoint, then plain HTTP to `/mcp`. */
import type { Jar, client } from './harness.ts';

type Web = ReturnType<typeof client>;
export const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

export async function makeToken(web: Web, jar: Jar, space: string, body: Record<string, unknown> = {}): Promise<{ token: string; id: string }> {
  const r = await web.json(jar, 'POST', '/v1/tokens', { name: 'test', ...body }, space);
  if (r.status !== 201) throw new Error(`token ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as { token: string; id: string };
}

/** The raw answer of one JSON-RPC request (the 2025 revision: no session needed). */
export function post(web: Web, token: string | null, method: string, params: unknown = {}, headers: Record<string, string> = {}) {
  return web.http.app.request('/mcp', {
    method: 'POST',
    headers: { ...MCP_HEADERS, ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

export async function rpc(res: Response): Promise<any> {
  const text = await res.text();
  const data = /^data: (.*)$/m.exec(text)?.[1] ?? text;
  return JSON.parse(data);
}

/** The five tools bound to a token. A refusal comes back as `{ error }`; `raw` keeps every byte the agent got. */
export function agent(web: Web, token: string) {
  const raw: string[] = [];
  const tool = async (name: string, args: unknown = {}): Promise<any> => {
    const res = await post(web, token, 'tools/call', { name, arguments: args });
    const body = await rpc(res);
    raw.push(JSON.stringify(body));
    if (!body.result) throw new Error(`${name}: ${res.status} ${JSON.stringify(body)}`);
    return JSON.parse(body.result.content[0].text);
  };
  return {
    raw,
    tool,
    context: () => tool('koles_context'),
    discover: (a: unknown = {}) => tool('koles_discover', a),
    query: (a: unknown) => tool('koles_query', a),
    execute: (command: string, input: unknown = {}, more: Record<string, unknown> = {}) => tool('koles_execute', { command, input, ...more }),
    batch: (steps: Array<[string, unknown]>, more: Record<string, unknown> = {}) => tool('koles_batch', { steps: steps.map(([command, input]) => ({ command, input })), ...more }),
    /** Every row of the catalogue. */
    async all(a: Record<string, unknown> = {}): Promise<string[][]> {
      const out: string[][] = [];
      for (let cursor: string | null | undefined; cursor !== null; ) {
        const p = await tool('koles_discover', { ...a, ...(cursor && { cursor }) });
        out.push(...p.items);
        cursor = p.next;
      }
      return out;
    },
  };
}
/** A table answer as objects. */
export const objects = (t: { cols: string[]; rows: unknown[][] }): Array<Record<string, any>> => t.rows.map((r) => Object.fromEntries(t.cols.map((c, i) => [c, r[i]])));
