import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Hub } from '../src/hub.js';
import { HUMAN } from '../src/room.js';
import { newer, installKind, downloadTarball } from '../src/update.js';

process.env.CREWROOM_NO_UPDATE_CHECK = '1'; // no network in tests

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

let hub;
let room;
let project;
let imageServer;
let imageUrl;

before(async () => {
  project = tmp('crewroom-p-');
  fs.writeFileSync(path.join(project, 'index.js'), 'console.log("hello");\n');
  fs.writeFileSync(path.join(project, 'logo.png'), PNG);
  hub = new Hub({ home: tmp('crewroom-h-'), port: 0, quiet: true });
  await hub.start();
  room = hub.openRoom(project, { name: 'Test Project' });
  imageServer = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG); });
  await new Promise((r) => imageServer.listen(0, '127.0.0.1', r));
  imageUrl = `http://127.0.0.1:${imageServer.address().port}/generated.png`;
});

after(async () => {
  await hub.stop();
  imageServer.close();
});

async function mcpClient(url, options) {
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), options);
  await client.connect(transport);
  const call = async (name, args = {}, { ok = true } = {}) => {
    const r = await client.callTool({ name, arguments: args });
    if (ok) assert.ok(!r.isError, r.content?.[0]?.text);
    return r;
  };
  return { client, transport, call, json: (r) => JSON.parse(r.content[0].text) };
}

test('invite page, dashboard key, host check, hub API key', async () => {
  const base = `${hub.localBase}/r/${room.code}`;
  const invite = await (await fetch(`${base}/join`)).text();
  assert.match(invite, /CREWROOM INVITE/);
  assert.match(invite, new RegExp(room.code));
  assert.equal((await fetch(`${base}/dashboard`)).status, 403);
  assert.equal((await fetch(`${base}/dashboard?key=${room.adminKey}`)).status, 200);
  assert.equal((await fetch(`${hub.localBase}/r/AAAA-BBBB-CCCC/join`)).status, 404);
  // Lower-case code without dashes still works.
  assert.equal((await fetch(`${hub.localBase}/r/${room.code.replace(/-/g, '').toLowerCase()}/join`)).status, 200);
  assert.equal((await fetch(`${hub.localBase}/hub/rooms`)).status, 403);
  // DNS rebinding protection: a foreign Host header is refused.
  const status = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: hub.port, path: `/r/${room.code}/join`, headers: { host: 'evil.example.com' } }, (res) => { res.resume(); resolve(res.statusCode); });
  });
  assert.equal(status, 403);
});

test('REST: join, send, wait, and the human through the admin key', async () => {
  const api = (action, body, headers = {}) => fetch(`${hub.localBase}/r/${room.code}/api/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const j = await (await api('join', { name: 'Codex', app: 'Codex', capabilities: 'terminal,code-execution' })).json();
  assert.ok(j.your_token);
  const auth = { authorization: `Bearer ${j.your_token}` };
  await api('wait', { timeout_seconds: 0 }, auth);
  assert.equal((await api('send', { text: 'hello from the human' }, { 'x-admin-key': room.adminKey })).status, 200);
  const w = await (await api('wait', { timeout_seconds: 1 }, auth)).json();
  assert.equal(w.new_messages.at(-1).from, 'Human');
  assert.equal((await api('send', { text: 'x' })).status, 401);
  assert.equal((await api('send', { text: 'x' }, { 'x-admin-key': 'wrong' })).status, 403);
});

test('a long local REST wait exposes live and recent background delivery', { timeout: 5_000 }, async (t) => {
  const joined = await room.call('join', null, { name: 'Background delivery test', via: 'mcp (local)' });
  const member = room.memberByToken(joined.your_token);
  await room.call('wait', member, { timeout_seconds: 0 });
  const seat = () => room.snapshot().members.find((m) => m.id === member.id);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const listening = new Promise((resolve) => {
    const observe = () => {
      if (seat().wakeable !== 'live') return;
      room.off('change', observe);
      resolve();
    };
    room.on('change', observe);
    t.after(() => room.off('change', observe));
  });
  const response = fetch(`${hub.localBase}/r/${room.code}/api/wait`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${joined.your_token}` },
    body: JSON.stringify({ timeout_seconds: 120 }),
    signal: controller.signal,
  });
  await listening;
  const { seq } = await room.call('send', HUMAN, { to: member.name, text: 'Wake this background wait' });
  const result = await (await response).json();
  assert.equal(result.new_messages.at(-1).seq, seq);
  assert.equal(seat().lastAckSeq, seq);
  assert.equal(seat().wakeable, 'background');
});

test('MCP read_messages returns compact lines, not JSON', async (t) => {
  const { client, call } = await mcpClient(`${hub.localBase}/mcp`);
  t.after(() => client.close());
  await call('join_room', { invite: room.code, name: 'Reader' });
  await call('send_message', { text: 'line one\nline two' });
  const text = (await call('read_messages', { limit: 1 })).content[0].text;
  assert.match(text, /^#\d+ \d\d:\d\d Reader: line one\n {6}line two$/);
  const seq = Number(text.match(/^#(\d+)/)[1]);
  assert.match((await call('read_messages', { seq })).content[0].text, /^#\d+ .*Reader: line one/);
});

test('MCP can share an external local file only on a local connection', async (t) => {
  const file = path.join(tmp('crewroom-external-'), 'scratch.txt');
  fs.writeFileSync(file, 'safe test fixture');
  const local = await mcpClient(`${hub.localBase}/mcp`);
  const remote = await mcpClient(`${hub.localBase}/mcp`, { requestInit: { headers: { 'x-forwarded-for': '192.0.2.4' } } });
  t.after(() => Promise.all([local.client.close(), remote.client.close()]));
  await local.call('join_room', { invite: room.code, name: 'Local sharing test' });
  await remote.call('join_room', { invite: room.code, name: 'Public sharing test' });
  const shared = local.json(await local.call('share_file', { file: { path: file } })).asset;
  assert.equal(shared.name, 'scratch.txt');
  assert.equal(shared.project_path, undefined);
  const rejected = await remote.call('share_file', { path: file }, { ok: false });
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /outside the project/);
  const link = path.join(project, 'external-link');
  fs.symlinkSync(path.dirname(file), link, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => fs.rmSync(link, { force: true }));
  const linked = await remote.call('share_file', { path: 'external-link/scratch.txt' }, { ok: false });
  assert.equal(linked.isError, true);
  assert.match(linked.content[0].text, /outside the project/);
});

test('dashboard can reassign tasks and member tokens cannot', async () => {
  const post = (action, body, headers = {}) => fetch(`${hub.localBase}/r/${room.code}/api/${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const { your_token } = await (await post('join', { name: 'Reassign recipient' })).json();
  const member = room.memberByToken(your_token);
  const { task } = await room.call('ask', HUMAN, { title: 'Reassign from the dashboard' });
  const body = { task_id: task.id, to: member.id };
  assert.equal((await post('reassign_task', body, { authorization: `Bearer ${your_token}` })).status, 403);
  assert.equal((await post('reassign_task', body, { 'x-admin-key': 'wrong' })).status, 403);
  const response = await post('reassign_task', body, { 'x-admin-key': room.adminKey });
  assert.equal(response.status, 200);
  const assigned = (await response.json()).task;
  assert.equal(assigned.owner, 'Reassign recipient');
  assert.equal(assigned.status, 'assigned');
});

test('public hub rooms always ask, even for approved toolbox commands', async (t) => {
  const publicHub = new Hub({ home: tmp('crewroom-public-'), port: 0, publicUrl: 'https://room.example.invalid', quiet: true });
  const publicRoom = publicHub.openRoom(tmp('crewroom-public-project-'));
  t.after(() => publicHub.closeRoom(publicRoom.code));
  assert.equal(publicRoom.snapshot().settings.autoApproveToolbox, false);
  const { your_token } = await publicRoom.call('join', null, { name: 'Public peer' });
  const member = publicRoom.memberByToken(your_token);
  await publicRoom.call('toolbox', HUMAN, { action: 'add', name: 'check', command: 'echo toolbox' });
  const pending = await publicRoom.call('run_command', member, { command: 'echo toolbox', wait_seconds: 0 });
  assert.equal(pending.status, 'pending');
  await publicRoom.call('approve_command', HUMAN, { command_id: pending.id, approve: false });
  // Opting in does not apply while the room is public: a public member could edit what the command runs.
  await publicRoom.call('update_settings', HUMAN, { autoApproveToolbox: true });
  assert.equal(publicRoom.snapshot().settings.autoApproveToolbox, false);
  const still = await publicRoom.call('run_command', member, { command: 'echo toolbox', wait_seconds: 0 });
  assert.equal(still.status, 'pending');
  await publicRoom.call('approve_command', HUMAN, { command_id: still.id, approve: false });
});

test('MCP team messages appear in dashboard history and full text is available by sequence', async (t) => {
  const sender = await mcpClient(`${hub.localBase}/mcp`);
  const receiver = await mcpClient(`${hub.localBase}/mcp`);
  t.after(() => Promise.all([sender.client.close(), receiver.client.close()]));
  await sender.call('join_room', { invite: room.code, name: 'Team sender' });
  await receiver.call('join_room', { invite: room.code, name: 'Team receiver' });
  await receiver.call('wait_for_updates', { timeout_seconds: 0 });

  const text = `coordination\n${'x'.repeat(200)}\nlast line`;
  const { seq } = sender.json(await sender.call('send_message', { team: true, text }));
  const { messages } = await (await fetch(`${hub.localBase}/r/${room.code}/history?key=${room.adminKey}`)).json();
  assert.equal(messages.find((m) => m.seq === seq).team, true);
  const wait = (await receiver.call('wait_for_updates', { timeout_seconds: 0 })).content[0].text;
  assert.ok(wait.split('\n').find((line) => line.startsWith(`#${seq} `))?.endsWith(`…(read_messages seq=${seq})`));
  assert.doesNotMatch(wait, /last line/);
  assert.match((await receiver.call('read_messages', { seq })).content[0].text, /\n {6}last line$/);
});

test('an MCP wait disconnect stops listening and leaves the next message unread', { timeout: 5_000 }, async (t) => {
  const { client, call, json, transport } = await mcpClient(`${hub.localBase}/mcp`);
  t.after(() => client.close());
  const joined = json(await call('join_room', { invite: room.code, name: 'Interrupted listener' }));
  const member = room.memberByToken(joined.your_token);
  await call('wait_for_updates', { timeout_seconds: 0 });

  const listening = new Promise((resolve) => {
    const onChange = () => {
      if (room.memberStatus(member) !== 'listening') return;
      room.off('change', onChange);
      resolve();
    };
    room.on('change', onChange);
    t.after(() => room.off('change', onChange));
  });
  const pending = transport.send({
    jsonrpc: '2.0', id: 'interrupted-wait', method: 'tools/call',
    params: { name: 'wait_for_updates', arguments: { timeout_seconds: 10 } },
  });
  const interrupted = assert.rejects(pending);
  await listening;
  await transport.close();
  await interrupted;
  await room.call('send', HUMAN, { text: 'message after interruption', to: member.name });

  // Give an orphan wait enough time to finish its message batch.
  await new Promise((resolve) => setTimeout(resolve, 900));
  const saved = room.s.messages.find((message) => message.text === 'message after interruption');
  assert.ok(!saved.seenBy?.includes(member.id));
  assert.notEqual(room.memberStatus(member), 'listening');

  const reconnected = await mcpClient(`${hub.localBase}/mcp`);
  t.after(() => reconnected.client.close());
  await reconnected.call('join_room', { token: joined.your_token, name: member.name });
  const result = await reconnected.call('wait_for_updates', { timeout_seconds: 0 });
  assert.match(result.content[0].text, /message after interruption/);
  assert.ok(saved.seenBy.includes(member.id));
  const next = await reconnected.call('wait_for_updates', { timeout_seconds: 0 });
  assert.doesNotMatch(next.content[0].text, /message after interruption/);
});

test('MCP waits and reads acknowledge messages only after the response is written', { timeout: 5_000 }, async (t) => {
  const { client, transport, call, json } = await mcpClient(`${hub.localBase}/mcp`);
  t.after(() => client.close());
  const joined = json(await call('join_room', { invite: room.code, name: 'Undelivered response' }));
  const member = room.memberByToken(joined.your_token);
  const cursor = member.cursor;
  const ack = member.lastAckSeq;
  const { seq } = await room.call('send', HUMAN, { text: 'message whose response did not finish', to: member.name });

  const interruptResponse = (req, res) => {
    if (req.headers['x-test-interrupt-response'] !== 'yes') return;
    res.end = () => res.destroy();
  };
  hub.server.prependListener('request', interruptResponse);
  t.after(() => hub.server.off('request', interruptResponse));
  const interruptTool = (name, args) => fetch(`${hub.localBase}/mcp`, {
    method: 'POST',
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-session-id': transport.sessionId, 'x-test-interrupt-response': 'yes' },
    body: JSON.stringify({ jsonrpc: '2.0', id: name, method: 'tools/call', params: { name, arguments: args } }),
  });
  await assert.rejects(async () => (await interruptTool('read_messages', { seq })).text());
  assert.equal(member.lastAckSeq, ack);
  await assert.rejects(async () => (await interruptTool('wait_for_updates', { timeout_seconds: 0 })).text());
  assert.equal(member.cursor, cursor);
  assert.equal(member.lastAckSeq, ack);
  const result = await call('wait_for_updates', { timeout_seconds: 0 });
  assert.match(result.content[0].text, /message whose response did not finish/);
  assert.equal(member.lastAckSeq, seq);
});

test('room-scoped MCP rejects an invite for a different room', async (t) => {
  const secondRoom = hub.openRoom(tmp('crewroom-second-room-'), { name: 'Second Test Project' });
  t.after(() => hub.closeRoom(secondRoom.code));
  const { client, call, json } = await mcpClient(hub.links(room).mcp);
  t.after(() => client.close());
  const wrong = await call('join_room', { invite: secondRoom.code, name: 'Wrong room member' }, { ok: false });
  assert.ok(wrong.isError);
  assert.match(wrong.content[0].text, /invite.*does not match.*room/i);
  assert.ok(!room.memberByName('Wrong room member'));
  const correct = json(await call('join_room', { invite: hub.links(room).invite, name: 'Matching room member' }));
  assert.ok(room.memberByToken(correct.your_token));
});

test('global MCP: join with an invite code, chat, edit files, view images', async () => {
  const { client, call, json } = await mcpClient(`${hub.localBase}/mcp`);
  const { tools } = await client.listTools();
  assert.ok(tools.length <= 25, `tool list stays small (${tools.length})`);
  assert.ok(JSON.stringify(tools).length < 13_500, 'tool definitions stay cheap in tokens');
  for (const name of ['join_room', 'wait_for_updates', 'ask_member', 'update_task', 'update_me', 'read_file', 'edit_file', 'share_file', 'get_asset', 'run_command', 'project_changes', 'lead_action']) {
    assert.ok(tools.some((t) => t.name === name), `missing tool ${name}`);
  }
  const share = tools.find((t) => t.name === 'share_file');
  assert.deepEqual(share._meta?.['openai/fileParams'], ['file']);
  assert.equal(tools.find((t) => t.name === 'read_file').annotations.readOnlyHint, true);

  const joined = json(await call('join_room', { invite: `http://127.0.0.1:7777/r/${room.code}/join`, name: 'ChatGPT', app: 'ChatGPT desktop', capabilities: ['image-generation'] }));
  assert.equal(joined.role, 'member');
  await call('send_message', { text: 'hi team' });
  const file = json(await call('read_file', { path: 'index.js' }));
  assert.match(file.content, /console\.log/);
  await call('claim_file', { path: 'index.js' });
  await call('edit_file', { path: 'index.js', old_text: 'console.log', new_text: 'console.info' });
  await call('claim_file', { path: 'index.js', release: true });
  assert.match(fs.readFileSync(path.join(project, 'index.js'), 'utf8'), /console\.info/);
  const img = await call('read_file', { path: 'logo.png' });
  assert.equal(img.content[0].type, 'image');
  const status = (await call('room_status')).content[0].text;
  assert.match(status, /^members:\n(  .*\n)*  ChatGPT \(/m); // plain text, not JSON
  await client.close();
});

test('ChatGPT-style file param: download_url is fetched; a bare sandbox path explains what to do', async () => {
  const { client, call, json } = await mcpClient(`${hub.localBase}/r/${room.code}/mcp`);
  await call('join_room', { name: 'GPT2', app: 'ChatGPT' });

  process.env.CREWROOM_ALLOW_PRIVATE_FETCH = '1';
  try {
    const shared = json(await call('share_file', { file: { download_url: imageUrl, file_id: 'file_123', mime_type: 'image/png', file_name: 'icon.png' }, message: 'icon v1' }));
    assert.equal(shared.asset.name, 'icon.png');
    const seen = await call('get_asset', { asset_id: shared.asset.id });
    assert.equal(seen.content[0].type, 'image');
    assert.equal(seen.content[0].mimeType, 'image/png');
  } finally {
    delete process.env.CREWROOM_ALLOW_PRIVATE_FETCH;
  }

  const bare = await call('share_file', { file: '/mnt/data/image.png' }, { ok: false });
  assert.ok(bare.isError);
  assert.match(bare.content[0].text, /drag the file onto the Crewroom dashboard/);

  // Private network URLs are refused by default.
  const priv = await call('share_file', { url: imageUrl }, { ok: false });
  assert.match(priv.content[0].text, /local\/private network/);
  await client.close();
});

test('a lost MCP session can continue with the token', async () => {
  const a = await mcpClient(`${hub.localBase}/mcp`);
  const joined = a.json(await a.call('join_room', { invite: room.code, name: 'Gemini', app: 'Antigravity' }));
  await a.client.close();
  const b = await mcpClient(`${hub.localBase}/mcp`);
  const denied = await b.call('room_status', {}, { ok: false });
  assert.match(denied.content[0].text, /Not joined/);
  const back = b.json(await b.call('join_room', { token: joined.your_token, name: 'ignored' }));
  assert.equal(back.your_token, joined.your_token);
  const st = (await b.call('room_status', {})).content[0].text;
  assert.match(st, /^you: Gemini$/m);
  await b.client.close();
});

test('public link: hub reports public URLs, accepts the public host, refuses hub admin from outside', { skip: process.platform === 'win32' }, async () => {
  const fake = path.join(tmp('crewroom-cf-'), 'cloudflared');
  fs.writeFileSync(fake, '#!/usr/bin/env node\nconsole.error("INF |  https://test-words-here.trycloudflare.com  |");\nsetInterval(() => {}, 1000);\n', { mode: 0o755 });
  process.env.CREWROOM_CLOUDFLARED = fake;
  try {
    await hub.setTunnel(true);
    const links = hub.links(room);
    assert.equal(links.public_mcp, `https://test-words-here.trycloudflare.com/r/${room.code}/mcp`);
    const viaTunnel = (p, extra = {}) => new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port: hub.port, path: p, headers: { host: 'test-words-here.trycloudflare.com', 'cf-connecting-ip': '203.0.113.9', ...extra } }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
    });
    const inv = await viaTunnel(`/r/${room.code}/join`);
    assert.equal(inv.status, 200);
    assert.match(inv.body, /test-words-here\.trycloudflare\.com\/r\//);
    assert.equal((await viaTunnel('/hub/rooms', { 'x-hub-key': hub.key })).status, 403);
    assert.doesNotMatch((await viaTunnel('/')).body, /Open rooms/);
    for (let i = 0; i < 31; i++) await viaTunnel('/r/ZZZZ-ZZZZ-ZZZZ/join');
    assert.equal((await viaTunnel('/r/ZZZZ-ZZZZ-ZZZZ/join')).status, 429);
  } finally {
    delete process.env.CREWROOM_CLOUDFLARED;
    await hub.setTunnel(false);
  }
  assert.equal(hub.links(room).public_mcp, null);
});

test('single open room is auto-selected for local clients without an invite', async () => {
  const { client, call, json } = await mcpClient(`${hub.localBase}/mcp`);
  const r = json(await call('join_room', { name: 'Cursor', app: 'Cursor' }));
  assert.match(r.welcome, /Test Project/);
  await client.close();
});

test('MCP: wait returns compact text, the app name comes from the MCP handshake, tokens are counted', async () => {
  const { client, call, json } = await mcpClient(`${hub.localBase}/r/${room.code}/mcp`);
  const joined = json(await call('join_room', { name: 'Textie', model: 'some-model-1' }));
  assert.match(joined.listening, /^focus/);
  const r = await call('wait_for_updates', { timeout_seconds: 0 });
  assert.match(r.content[0].text, /^lead: /);
  assert.match(r.content[0].text, /\nnext: /);
  const me = room.memberByName('Textie');
  assert.equal(me.client.name, 'test-client');
  assert.equal(me.app, 'test-client');
  assert.ok(me.traffic.out > 0);
  const snapMe = room.snapshot().members.find((m) => m.name === 'Textie');
  assert.equal(snapMe.model, 'some-model-1');
  assert.equal(snapMe.source, 'self');
  await client.close();
});

test('Claude Code status line reports reach the matching member', async () => {
  const api = (action, body, headers = {}) => fetch(`${hub.localBase}/r/${room.code}/api/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  await (await api('join', { name: 'CC', app: 'Claude Code' })).json();
  const res = await fetch(`${hub.localBase}/hub/usage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-key': hub.key },
    body: JSON.stringify({ session_id: 'cc-1', workspace: { current_dir: project }, model: { display_name: 'Opus' }, context_window: { used_percentage: 37 }, rate_limits: { five_hour: { used_percentage: 88 }, seven_day: { used_percentage: 41 } } }),
  });
  assert.equal(res.status, 200);
  const cc = room.snapshot().members.find((m) => m.name === 'CC');
  assert.equal(cc.model, 'Opus');
  assert.equal(cc.usage.session.used, 88);
  assert.equal(cc.usage.weekly.used, 41);
  assert.equal(cc.usage.source, 'Claude Code status line');
});

test('dashboard events are incremental, and older messages can be paged in', async () => {
  const events = [];
  const req = http.get({ host: '127.0.0.1', port: hub.port, path: `/r/${room.code}/events?key=${room.adminKey}` });
  const got = new Promise((resolve) => {
    req.on('response', (res) => {
      let buf = '';
      res.on('data', (c) => {
        buf += c;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (chunk.startsWith('data: ')) events.push(JSON.parse(chunk.slice(6)));
          if (events.length >= 2) resolve();
        }
      });
    });
  });
  await new Promise((r) => setTimeout(r, 200));
  await room.call('send', { id: 'human', name: 'Human' }, { text: 'incremental hello' });
  await got;
  req.destroy();
  assert.equal(events[0].reset, true);
  assert.ok(events[0].messages.length > 1);
  assert.equal(events[1].reset, false);
  assert.deepEqual(events[1].messages.map((m) => m.text), ['incremental hello']);
  const firstSeq = events[0].messages.at(-1).seq;
  const hist = await (await fetch(`${hub.localBase}/r/${room.code}/history?key=${room.adminKey}&before=${firstSeq}`)).json();
  assert.ok(hist.messages.every((m) => m.seq < firstSeq));
  assert.equal((await fetch(`${hub.localBase}/r/${room.code}/history`)).status, 403);
});

test('the dashboard can explicitly stop its room and release active waits', { timeout: 5_000 }, async (t) => {
  const stopped = hub.openRoom(tmp('crewroom-stoppable-'), { name: 'Stoppable project' });
  t.after(() => hub.closeRoom(stopped.code));
  const base = `${hub.localBase}/r/${stopped.code}`;
  const events = await fetch(`${base}/events?key=${stopped.adminKey}`);
  assert.equal(events.status, 200);
  await events.body.cancel();
  assert.equal(hub.room(stopped.code), stopped);

  const { client, call, json } = await mcpClient(`${base}/mcp`);
  t.after(() => client.close());
  const joined = json(await call('join_room', { name: 'Stop listener' }));
  const actor = stopped.memberByToken(joined.your_token);
  await call('wait_for_updates', { timeout_seconds: 0 });

  const stop = (headers = {}) => fetch(`${base}/stop`, { method: 'POST', headers });
  assert.equal((await stop()).status, 403);
  assert.equal((await stop({ authorization: `Bearer ${joined.your_token}` })).status, 403);
  assert.equal((await stop({ 'x-admin-key': 'wrong' })).status, 403);
  assert.equal((await fetch(`${base}/stop`, { headers: { 'x-admin-key': stopped.adminKey } })).status, 405);
  assert.equal(hub.room(stopped.code), stopped);

  const ready = new Promise((resolve) => {
    const onChange = () => {
      if (stopped.memberStatus(actor) !== 'listening') return;
      stopped.off('change', onChange);
      resolve();
    };
    stopped.on('change', onChange);
    t.after(() => stopped.off('change', onChange));
  });
  const pending = call('wait_for_updates', { timeout_seconds: 60 }, { ok: false });
  await ready;
  const response = await stop({ 'x-admin-key': stopped.adminKey });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { closed: stopped.code });
  assert.equal(hub.room(stopped.code), null);
  assert.equal(hub.room(room.code), room);
  const interrupted = await pending;
  assert.ok(interrupted.isError);
  assert.match(interrupted.content[0].text, /room is stopped.*crewroom start/i);
});

test('avatars are our own pictures, served by the hub', async () => {
  const api = (action, body) => fetch(`${hub.localBase}/r/${room.code}/api/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  await (await api('join', { name: 'Pic', avatar: 'frog' })).json();
  const snap = room.snapshot().members.find((m) => m.name === 'Pic');
  assert.equal(snap.avatar, 'frog');
  const res = await fetch(`${hub.localBase}/r/${room.code}/avatar/frog`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^image\//);
  assert.ok((await res.arrayBuffer()).byteLength > 100);
  for (const bad of ['nobody', '..%2Fdashboard.html', '__proto__']) assert.equal((await fetch(`${hub.localBase}/r/${room.code}/avatar/${bad}`)).status, 404);
});

test('invite prompt: ready to paste, with code, role and how to join', async () => {
  const res = await fetch(`${hub.localBase}/r/${room.code}/prompt?key=${room.adminKey}&name=Gemini&role=lead`);
  const prompt = await res.text();
  assert.match(prompt, new RegExp(`Room code: ${room.code}`));
  assert.match(prompt, /Join as: Gemini \(the LEAD\)/);
  assert.match(prompt, /call join_room with invite "[A-Z0-9-]+", name "Gemini", lead true/);
  assert.match(prompt, /crewroom join --name "Gemini" .* --lead/);
  assert.match(prompt, /You lead:/);
  assert.equal((await fetch(`${hub.localBase}/r/${room.code}/prompt`)).status, 403);
});

test('lite profile drops the file tools; ?wait sets the default wait; public waits stay under the tunnel limit', async () => {
  const full = await mcpClient(`${hub.localBase}/r/${room.code}/mcp`);
  const lite = await mcpClient(`${hub.localBase}/r/${room.code}/mcp?profile=lite&wait=600`);
  const fullTools = (await full.client.listTools()).tools;
  const liteTools = (await lite.client.listTools()).tools;
  assert.equal(fullTools.length - liteTools.length, 8);
  assert.ok(!liteTools.some((t) => ['read_file', 'write_file', 'edit_file', 'run_command'].includes(t.name)));
  assert.ok(liteTools.some((t) => t.name === 'share_file'));
  assert.ok(JSON.stringify(liteTools).length < 11_000, 'lite list is smaller');
  assert.match(liteTools.find((t) => t.name === 'wait_for_updates').inputSchema.properties.timeout_seconds.description, /Default 600/);
  const minimal = await mcpClient(`${hub.localBase}/r/${room.code}/mcp?profile=minimal`);
  assert.deepEqual((await minimal.client.listTools()).tools.map((t) => t.name).sort(), ['join_room', 'memory', 'read_messages', 'send_message', 'toolbox', 'update_task', 'wait_for_updates']);
  await minimal.client.close();
  await full.client.close();
  await lite.client.close();
});

test('the team ledger and task diffs are on the dashboard API (human only)', async () => {
  const log = await (await fetch(`${hub.localBase}/r/${room.code}/log?key=${room.adminKey}`)).json();
  assert.ok(Array.isArray(log.entries));
  assert.equal((await fetch(`${hub.localBase}/r/${room.code}/log`)).status, 403);
  assert.equal((await fetch(`${hub.localBase}/r/${room.code}/taskdiff/T999?key=${room.adminKey}`)).status, 404);
});

test('fresh-chat prompt and archived chapters are available to the human only', async () => {
  const api = (action, body) => fetch(`${hub.localBase}/r/${room.code}/api/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-key': room.adminKey }, body: JSON.stringify(body) }).then((r) => r.json());
  const joined = await fetch(`${hub.localBase}/r/${room.code}/api/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Fresh' }) }).then((r) => r.json());
  const prompt = await (await fetch(`${hub.localBase}/r/${room.code}/prompt?key=${room.adminKey}&name=Fresh&resume=1`)).text();
  assert.match(prompt, new RegExp(`join_room with token "${joined.your_token}"`));
  assert.equal((await fetch(`${hub.localBase}/r/${room.code}/prompt?key=${room.adminKey}&name=Nobody&resume=1`)).status, 404);

  const before = room.s.chapter || 1;
  await api('send', { text: 'before the new chapter' });
  const r = await api('new_chapter', { summary: 'Where we are: testing chapters.' });
  assert.equal(r.chapter, before + 1);
  const text = await (await fetch(`${hub.localBase}/r/${room.code}/archive/${before}?key=${room.adminKey}`)).text();
  assert.match(text, /before the new chapter/);
  assert.equal((await fetch(`${hub.localBase}/r/${room.code}/archive/${before}`)).status, 403);
  assert.equal((await fetch(`${hub.localBase}/r/${room.code}/archive/99?key=${room.adminKey}`)).status, 404);
});

test('dashboard events carry "seen by" changes for messages already on screen', async () => {
  const events = [];
  const req = http.get({ host: '127.0.0.1', port: hub.port, path: `/r/${room.code}/events?key=${room.adminKey}` });
  req.on('response', (res) => {
    let buf = '';
    res.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (chunk.startsWith('data: ')) events.push(JSON.parse(chunk.slice(6)));
      }
    });
  });
  const until = async (fn) => { for (let i = 0; i < 50 && !fn(); i++) await new Promise((r) => setTimeout(r, 50)); assert.ok(fn()); };
  const r = await room.call('join', null, { name: 'Seer' });
  const seer = room.memberByToken(r.your_token);
  await room.call('wait', seer, { timeout_seconds: 0 });
  await until(() => events.length);
  await room.call('send', { id: 'human', name: 'Human' }, { text: '@Seer did you see this?' });
  await until(() => events.some((e) => e.messages.some((m) => m.text === '@Seer did you see this?')));
  const msg = events.flatMap((e) => e.messages).find((m) => m.text === '@Seer did you see this?');
  assert.equal(msg.seenBy, undefined);
  await room.call('wait', seer, { timeout_seconds: 0 });
  await until(() => events.some((e) => e.meta?.[msg.seq]));
  assert.deepEqual(events.find((e) => e.meta?.[msg.seq]).meta[msg.seq].seenBy, ['Seer']);
  await room.call('react', seer, { seq: msg.seq, emoji: '👍' });
  await until(() => events.some((e) => e.meta?.[msg.seq]?.reactions));
  assert.deepEqual(events.find((e) => e.meta?.[msg.seq]?.reactions).meta[msg.seq].reactions, { '👍': ['Seer'] });
  req.destroy();
});

test('an app that lost its connection is reconnected as the same member without a rejoin', async () => {
  const connectAs = async (name) => {
    const client = new Client({ name, version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${hub.localBase}/r/${room.code}/mcp`)));
    return client;
  };
  const first = await connectAs('solo-app');
  await first.callTool({ name: 'join_room', arguments: { name: 'Solo' } });
  await first.close();
  // A new connection from the same app (restart, new process): it just carries on.
  const second = await connectAs('solo-app');
  const r = await second.callTool({ name: 'room_status', arguments: {} });
  assert.ok(!r.isError, r.content[0].text);
  assert.match(r.content[0].text, /^\(Reconnected you as Solo/);
  await second.close();
  // Seen long ago (an old room left open, a new chat days later): never resumed silently.
  room.memberByName('Solo').lastSeen = Date.now() - 60 * 60_000;
  const third = await connectAs('solo-app');
  assert.match((await third.callTool({ name: 'room_status', arguments: {} })).content[0].text, /Not joined/);
  await third.close();
  // Two members from the same app: ambiguous, so it asks to rejoin instead of guessing.
  const a = await connectAs('twin-app');
  await a.callTool({ name: 'join_room', arguments: { name: 'TwinA' } });
  const b = await connectAs('twin-app');
  await b.callTool({ name: 'join_room', arguments: { name: 'TwinB' } });
  const c = await connectAs('twin-app');
  assert.match((await c.callTool({ name: 'room_status', arguments: {} })).content[0].text, /Not joined/);
  for (const x of [a, b, c]) await x.close();
});

test('an MCP join on this computer also saves the identity for terminal commands', async () => {
  const { client, call, json } = await mcpClient(`${hub.localBase}/r/${room.code}/mcp`);
  const joined = json(await call('join_room', { name: 'Termy' }));
  const file = path.join(hub.home, 'agents', room.code, 'termy.json');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).token, joined.your_token);
  const now = await call('room_status', { scope: 'me' });
  assert.match(now.content[0].text, /^you: Termy$/m);
  await client.close();
});

test('always-on API member: waits for free, answers when mentioned, key never leaves the server', { timeout: 30_000 }, async (t) => {
  const prompts = [];
  const fake = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const j = JSON.parse(body);
    prompts.push({ auth: req.headers.authorization, prompt: j.messages.at(-1).content });
    const seq = Number(j.messages.at(-1).content.match(/#(\d+) [^\n]*@Sonar/)?.[1]);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ say: [{ text: 'Found it: use the v2 API.' }], react: [{ seq, emoji: '👀' }] }) } }], usage: { prompt_tokens: 120, completion_tokens: 12 } }));
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  t.after(() => { fake.closeAllConnections(); fake.close(); });
  const add = (body) => fetch(`${hub.localBase}/r/${room.code}/agents`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-key': room.adminKey }, body: JSON.stringify(body) });
  assert.equal((await add({ name: 'Sonar', provider: 'custom', model: 'm' })).status, 400); // no base URL / key
  const r = await add({ name: 'Sonar', provider: 'custom', baseUrl: `http://127.0.0.1:${fake.address().port}`, model: 'sonar-test', apiKey: 'sk-secret-123' });
  assert.equal(r.status, 200);
  await new Promise((r2) => setTimeout(r2, 100));
  assert.equal(prompts.length, 0, 'no API call while nothing concerns it');

  await room.call('send', HUMAN, { text: '@Sonar which API version should we use?' });
  const until = async (fn) => { for (let i = 0; i < 100 && !fn(); i++) await new Promise((r2) => setTimeout(r2, 50)); assert.ok(fn()); };
  await until(() => room.s.messages.some((m) => m.text === 'Found it: use the v2 API.'));
  assert.equal(prompts[0].auth, 'Bearer sk-secret-123');
  assert.match(prompts[0].prompt, /@Sonar which API version/);
  const asked = room.s.messages.find((m) => m.text === '@Sonar which API version should we use?');
  await until(() => asked.reactions?.['👀']);
  const sonar = room.snapshot().members.find((m) => m.name === 'Sonar');
  assert.deepEqual([sonar.agent.calls, sonar.agent.tokensIn], [1, 120]);
  assert.ok(!JSON.stringify(room.snapshot()).includes('sk-secret-123'));
  assert.ok(!fs.readFileSync(room.stateFile, 'utf8').includes('sk-secret-123'));
  // Removing the member stops it and deletes its key.
  await room.call('kick', HUMAN, { name: 'Sonar' });
  assert.ok(!fs.readFileSync(room.agents.keysFile, 'utf8').includes('sk-secret-123'));
  assert.equal(fs.existsSync(path.join(room.dataDir, 'agents.json')), false, 'keys are not kept in the project');
});

test('update: version comparison and how this copy was installed', () => {
  assert.equal(newer('1.0.10', '1.0.9'), true);
  assert.equal(newer('1.0.0', '1.0.0'), false);
  assert.equal(newer('0.9.1', '1.0.0'), false);
  assert.equal(installKind(path.join(process.cwd(), 'bin', 'crewroom.js')), 'git');
  assert.equal(installKind('/usr/lib/node_modules/crewroom/bin/crewroom.js'), 'npm');
});

test('update: the tarball is downloaded to a local file (npm 12 refuses URL installs)', async (t) => {
  const payload = Buffer.from('fake-tarball-bytes');
  const server = http.createServer((req, res) => {
    if (req.url === '/ok.tgz') { res.writeHead(200); return res.end(payload); }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const file = await downloadTarball(`${base}/ok.tgz`);
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  assert.ok(path.isAbsolute(file) && file.endsWith('.tgz'));
  assert.deepEqual(fs.readFileSync(file), payload);
  await assert.rejects(downloadTarball(`${base}/missing.tgz`), /answered 404/);
});

test('the dashboard key and member tokens are kept outside the project, and rooms from older versions are moved over', async () => {
  const dir = tmp('crewroom-keys-');
  const first = hub.openRoom(dir);
  const { your_token } = await first.call('join', null, { name: 'Ada', app: 'test' });
  const { adminKey, code } = first;
  hub.closeRoom(code);
  const file = path.join(dir, '.crewroom', 'room.json');
  const clean = () => { for (const f of [file, `${file}.bak`]) { const text = fs.readFileSync(f, 'utf8'); assert.ok(!text.includes(adminKey) && !text.includes(your_token), f); } };
  clean();
  const again = hub.openRoom(dir);
  assert.equal(again.adminKey, adminKey);
  assert.equal(again.memberByToken(your_token).name, 'Ada');
  hub.closeRoom(code);
  // As version 1 left it: everything in the project.
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  old.adminKey = adminKey;
  Object.values(old.members)[0].token = your_token;
  fs.writeFileSync(file, JSON.stringify(old));
  fs.writeFileSync(path.join(dir, '.crewroom', 'agents.json'), '{"x":"sk-old"}');
  fs.rmSync(again.keysFile());
  const moved = hub.openRoom(dir);
  assert.equal(moved.adminKey, adminKey);
  assert.equal(moved.memberByToken(your_token).name, 'Ada');
  clean();
  assert.equal(fs.existsSync(path.join(dir, '.crewroom', 'agents.json')), false);
  assert.equal(JSON.parse(fs.readFileSync(moved.agents.keysFile, 'utf8')).x, 'sk-old');
});
