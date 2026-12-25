import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { runningHub } from '../src/client.js';
import { cli, env, home, CLI } from '../test-support/cli.js';

before(async () => {
  await cli(['start', '--name', 'Demo', '--json']);
  await cli(['join', '--name', 'Claude', '--app', 'Claude Code', '--lead']);
});

test('stdio bridge: an app joins with the code, and survives a hub restart', async (t) => {
  const links = JSON.parse((await cli(['links', '--json'])).stdout);
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp'], env, stderr: 'pipe' });
  const client = new Client({ name: 'claude-desktop-sim', version: '1.0.0' });
  await client.connect(transport);
  t.after(() => client.close());
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    assert.ok(!r.isError, r.content?.[0]?.text);
    return JSON.parse(r.content[0].text);
  };
  const joined = await call('join_room', { invite: links.code, name: 'ChatGPT', app: 'ChatGPT desktop' });
  await call('send_message', { text: 'hello via stdio' });

  // Restart the hub underneath the bridge.
  await cli(['stop', '--all']);
  assert.ok(fs.existsSync(path.join(home, 'hub.pause.json')), 'shutdown persisted its pause');
  let returned = false;
  const pending = client.callTool({ name: 'room_status', arguments: {} })
    .then((result) => ({ result }), (error) => ({ error }))
    .finally(() => { returned = true; });
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(!(await runningHub(home)), 'the bridge must not restart the paused hub');
  assert.equal(returned, false, 'the bridge waits for an explicit start');
  await cli(['start', '--json']);
  // The bridge rejoins with the remembered token by itself.
  const { result, error } = await pending;
  assert.ifError(error);
  const st = result.content[0].text;
  assert.match(st, /^you: ChatGPT$/m);
  assert.match(st, /^room: Demo$/m);
});

test('stdio bridge stops sending progress after a wait is cancelled', { timeout: 10_000 }, async (t) => {
  await cli(['start', '--json']);
  const links = JSON.parse((await cli(['links', '--json'])).stdout);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, 'mcp'],
    env: { ...env, CREWROOM_WAIT_CHUNK: '1', CREWROOM_KEEPALIVE_MS: '100' },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'cancel-wait-sim', version: '1.0.0' });
  await client.connect(transport);
  t.after(() => client.close());
  await client.callTool({ name: 'join_room', arguments: { invite: links.code, name: 'Cancelled Waiter' } });
  await client.callTool({ name: 'wait_for_updates', arguments: { timeout_seconds: 0 } });

  const controller = new AbortController();
  let lateProgress = 0;
  const onmessage = transport.onmessage;
  transport.onmessage = (message) => {
    if (controller.signal.aborted && message.method === 'notifications/progress') lateProgress++;
    onmessage(message);
  };
  let firstProgress;
  const progress = new Promise((resolve) => { firstProgress = resolve; });
  const pending = client.callTool({ name: 'wait_for_updates', arguments: { timeout_seconds: 12 } }, undefined, {
    signal: controller.signal, onprogress: firstProgress,
  });
  await progress;
  controller.abort();
  await assert.rejects(pending);
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(lateProgress, 0);
  const status = await client.callTool({ name: 'room_status', arguments: { scope: 'me' } });
  assert.ok(!status.isError);
});
