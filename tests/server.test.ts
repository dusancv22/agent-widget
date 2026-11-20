import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeSource } from '../src/hub/claude/source';
import { HubServer } from '../src/hub/server';
import { SessionStore } from '../src/hub/store';
import type { HubState } from '../src/shared/types';

const TOKEN = 'c'.repeat(48);
let server: HubServer;
let store: SessionStore;
let base: string;
let uiDir: string;
let shutdownRequested = false;

beforeAll(async () => {
  uiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-ui-'));
  fs.writeFileSync(path.join(uiDir, 'index.html'), '<!doctype html><title>ui</title>');
  store = new SessionStore();
  server = new HubServer({
    config: { port: 0, token: TOKEN },
    store,
    claude: new ClaudeSource(store),
    version: 'test',
    uiDir,
    log: () => undefined,
    onShutdown: () => {
      shutdownRequested = true;
    },
  });
  await server.listen();
  base = `http://127.0.0.1:${server.port()}`;
});

afterAll(async () => {
  await server.close();
  fs.rmSync(uiDir, { recursive: true, force: true });
});

const auth = { 'x-agent-widget-token': TOKEN };
const hook = (body: unknown, headers: Record<string, string> = auth): Promise<Response> =>
  fetch(`${base}/hooks/claude`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

/** Sends a request with a chosen Host header, which fetch does not allow. */
function rawGet(pathname: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.port(), path: pathname, headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('HubServer', () => {
  it('answers the health check without a token', async () => {
    const body = (await (await fetch(`${base}/api/health`)).json()) as { ok: boolean; name: string };
    expect(body).toMatchObject({ ok: true, name: 'agent-widget-hub' });
  });

  it('rejects hook calls and API calls without the token', async () => {
    expect((await hook({ session_id: 'x', hook_event_name: 'Stop' }, {})).status).toBe(401);
    expect((await hook({ session_id: 'x', hook_event_name: 'Stop' }, { 'x-agent-widget-token': 'wrong' })).status).toBe(401);
    expect((await fetch(`${base}/api/state`)).status).toBe(401);
    expect(store.get('x')).toBeUndefined();
  });

  it('accepts a hook event with an empty 200 response and exposes the session', async () => {
    const response = await hook({ session_id: 's1', hook_event_name: 'UserPromptSubmit', cwd: 'C:\\repo\\Demo', prompt: 'hello there' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');

    const state = (await (await fetch(`${base}/api/state`, { headers: auth })).json()) as HubState;
    expect(state.sessions).toEqual([expect.objectContaining({ id: 's1', status: 'working', title: 'hello there' })]);
  });

  it('accepts the token as a cookie, as screens send it', async () => {
    expect((await fetch(`${base}/api/state`, { headers: { cookie: `aw_token=${TOKEN}` } })).status).toBe(200);
  });

  it('never fails a hook call, even for a body that is not JSON', async () => {
    const response = await fetch(`${base}/hooks/claude`, { method: 'POST', headers: auth, body: 'not json' });
    expect(response.status).toBe(200);
  });

  it('streams a snapshot first and then changes', async () => {
    const response = await fetch(`${base}/api/events`, { headers: auth });
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    const readEvent = async (): Promise<{ type: string; session?: { id: string; status: string } }> => {
      let text = '';
      while (!text.includes('\n\n')) text += decoder.decode((await reader.read()).value);
      return JSON.parse(text.replace(/^data: /, '')) as { type: string; session?: { id: string; status: string } };
    };

    expect((await readEvent()).type).toBe('snapshot');
    await hook({ session_id: 's1', hook_event_name: 'Stop' });
    expect(await readEvent()).toMatchObject({ type: 'session', session: { id: 's1', status: 'idle' } });
    await reader.cancel();
  });

  it('dismisses a session, and refuses the call from another web origin', async () => {
    const crossOrigin = await fetch(`${base}/api/sessions/s1/dismiss`, { method: 'POST', headers: { ...auth, origin: 'https://evil.example' } });
    expect(crossOrigin.status).toBe(403);
    expect(store.visible()).toHaveLength(1);

    expect((await fetch(`${base}/api/sessions/s1/dismiss`, { method: 'POST', headers: auth })).status).toBe(200);
    expect(store.visible()).toEqual([]);
    expect((await fetch(`${base}/api/sessions/unknown/dismiss`, { method: 'POST', headers: auth })).status).toBe(404);
  });

  it('refuses requests addressed to another host name', async () => {
    expect(await rawGet('/api/health', 'evil.example')).toBe(403);
    expect(await rawGet('/api/health', `localhost:${server.port()}`)).toBe(200);
  });

  it('serves the UI and does not serve files outside its folder', async () => {
    expect(await (await fetch(`${base}/`)).text()).toContain('<title>ui</title>');
    expect(await rawGet('/../package.json', `127.0.0.1:${server.port()}`)).not.toBe(200);
    expect((await fetch(`${base}/missing.js`)).status).toBe(404);
  });

  it('counts received hooks and asks the hub to stop on request', async () => {
    const stats = (await (await fetch(`${base}/api/stats`, { headers: auth })).json()) as { hooksReceived: number; hooksRejected: number };
    expect(stats.hooksReceived).toBeGreaterThanOrEqual(2);
    expect(stats.hooksRejected).toBe(2);

    expect((await fetch(`${base}/api/shutdown`, { method: 'POST', headers: auth })).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(shutdownRequested).toBe(true);
  });
});
