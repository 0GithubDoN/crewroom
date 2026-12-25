// What happens when someone opens a new chat in an AI app: the real bridge process, as apps start it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { cli, env, project, tmp, CLI } from '../test-support/cli.js';

const second = tmp('crewroom-p2-');
const elsewhere = tmp('crewroom-none-');
const open = new Set();
let links;
let links2;

/** A chat in an app. cwd: where the app starts the bridge; roots: the folder it reports instead (Cursor, VS Code). */
async function chat({ app = 'claude-code', cwd = project, roots } = {}) {
  const client = new Client({ name: app, version: '1' }, { capabilities: roots ? { roots: {} } : {} });
  if (roots) client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: roots.map((r) => ({ uri: pathToFileURL(r).href })) }));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp', '--lite'], cwd, env: { ...env, CLAUDE_PROJECT_DIR: '' }, stderr: 'ignore' }));
  open.add(client);
  const raw = async (name, args = {}, meta) => {
    const r = await client.callTool({ name, arguments: args, ...(meta && { _meta: meta }) });
    return { text: r.content[0].text, failed: !!r.isError };
  };
  const call = async (...a) => {
    const r = await raw(...a);
    assert.ok(!r.failed, r.text);
    return r.text;
  };
  return { raw, call, join: async (args = { name: 'Claude' }, meta) => JSON.parse(await call('join_room', args, meta)), close: async () => { open.delete(client); await client.close(); } };
}
const members = async () => (await (await fetch(links.invite.replace(/join$/, 'api/status'), { method: 'POST', headers: { 'x-admin-key': new URL(links.dashboard).searchParams.get('key'), 'content-type': 'application/json' }, body: '{}' })).json()).members;
const until = async (check, what) => { for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 50)); } assert.fail(what); };

before(async () => {
  links = JSON.parse((await cli(['start', '--name', 'First', '--json'])).stdout);
  links2 = JSON.parse((await cli(['start', '--name', 'Second', '--json'], { cwd: second })).stdout);
});
after(() => Promise.all([...open].map((c) => c.close().catch(() => {}))));

test('a new chat lands in its own project\'s room without a code, on the same address, as the same member', async () => {
  const one = await chat();
  assert.match((await one.join()).welcome, /"Claude" in room "First"/);
  await one.call('update_me', { checkpoint: 'half way through the parser' });
  await one.call('wait_for_updates', { timeout_seconds: 0 });
  await one.close();

  const sub = path.join(project, 'src', 'deep');
  fs.mkdirSync(sub, { recursive: true });
  const two = await chat({ cwd: sub });
  const back = await two.join();
  assert.match(back.welcome, /"Claude" in room "First"/);
  assert.equal(back.your_checkpoint, 'half way through the parser');
  assert.equal((await members()).filter((m) => m.name.startsWith('Claude')).length, 1);
  assert.equal(JSON.parse((await cli(['links', '--json'])).stdout).invite, links.invite);
  await two.close();

  const other = await chat({ cwd: second });
  assert.match((await other.join()).welcome, /in room "Second"/);
  await other.close();
  // An app that starts the bridge anywhere but says which folder is open.
  const cursor = await chat({ app: 'cursor', cwd: elsewhere, roots: [second] });
  assert.match((await cursor.join({ name: 'Cursor' })).welcome, /in room "Second"/);
  await cursor.close();
});

test('a project reached through a link is the same project: same room, same address', async () => {
  // As on macOS, where /var is a link to /private/var: apps and terminals name one folder differently.
  const link = path.join(tmp('crewroom-link-'), 'project');
  fs.symlinkSync(project, link, 'junction');
  const linked = await chat({ app: 'cursor', cwd: elsewhere, roots: [link] });
  assert.match((await linked.join({ name: 'Linked' })).welcome, /in room "First"/);
  // Files named through the link are the project's files; its managed folders and everything outside stay closed.
  const claim = async (p) => (await linked.raw('claim_file', { path: p })).text;
  assert.match(await claim(path.join(link, 'src', 'new.js')), /src\/new\.js/);
  assert.match(await claim(path.join(link, '.crewroom', 'room.json')), /managed automatically/);
  assert.match(await claim(path.join(elsewhere, 'x.js')), /outside the project/);
  await linked.close();
  assert.equal(JSON.parse((await cli(['start', '--json'], { cwd: link })).stdout).invite, links.invite);
});

test('a chat outside any project asks for the code instead of guessing, and says when the room is stopped', async () => {
  const lost = await chat({ cwd: elsewhere });
  assert.match((await lost.raw('join_room', { name: 'Claude' })).text, /Which room\?/);
  await lost.close();
  const third = tmp('crewroom-p3-');
  await cli(['start', '--json'], { cwd: third });
  await cli(['stop'], { cwd: third });
  const early = await chat({ cwd: third });
  assert.match((await early.raw('join_room', { name: 'Claude' })).text, /is stopped.*crewroom start/);
  await early.close();
});

test('two chats of one app at once work side by side; the token hands one over', async () => {
  const one = await chat({ app: 'gemini' });
  const first = await one.join({ name: 'Gemini' });
  const waiting = one.raw('wait_for_updates', { timeout_seconds: 20 });
  await until(async () => (await members()).find((m) => m.name === 'Gemini').status === 'listening', 'the first chat waits');

  const two = await chat({ app: 'gemini' });
  const beside = await two.join({ name: 'Gemini' });
  assert.match(beside.welcome, /"Gemini 2"/);
  assert.match(beside.note, /still working in another chat/);
  // The human pastes the "Fresh chat" prompt: the new chat takes over, the old one is told to stop.
  const three = await chat({ app: 'gemini' });
  assert.match((await three.join({ name: 'Gemini', token: first.your_token })).welcome, /"Gemini"/);
  const ended = await waiting;
  assert.ok(ended.failed);
  assert.match(ended.text, /continues in a newer chat/);
  assert.match((await one.raw('send_message', { text: 'still me?' })).text, /continues in a newer chat/);
  await three.call('send_message', { text: 'here now' });
  for (const c of [one, two, three]) await c.close();
});

test('one bridge shared by several chats (Codex) keeps them apart', async () => {
  const codex = await chat({ app: 'codex-mcp-client' });
  assert.match((await codex.join({ name: 'Codex' }, { threadId: 'thread-1' })).welcome, /"Codex"/);
  const waiting = codex.raw('wait_for_updates', { timeout_seconds: 3 }, { threadId: 'thread-1' });
  await until(async () => (await members()).find((m) => m.name === 'Codex').status === 'listening', 'thread 1 waits');
  assert.match((await codex.join({ name: 'Codex' }, { threadId: 'thread-2' })).welcome, /"Codex 2"/);
  await codex.call('send_message', { text: 'from the second thread' }, { threadId: 'thread-2' });
  const { messages } = await (await fetch(`${links.invite.replace(/join$/, 'history')}?key=${new URL(links.dashboard).searchParams.get('key')}`)).json();
  assert.equal(messages.find((m) => m.text === 'from the second thread').from, 'Codex 2');
  assert.ok(!(await waiting).failed);
  await codex.close();
});

test('after a hub restart every chat is back where it was, on the same address', async () => {
  const [a, b] = [await chat({ app: 'app-a' }), await chat({ app: 'app-b', cwd: second })];
  await a.join({ name: 'Anna' });
  await b.join({ name: 'Ben' });
  await cli(['stop', '--all']);
  await cli(['start', '--json']);
  assert.match(await a.call('room_status'), /room: First[\s\S]*you: Anna/);
  assert.match(await b.call('room_status'), /room: Second[\s\S]*you: Ben/);
  assert.equal(JSON.parse((await cli(['links', '--json'], { cwd: second })).stdout).invite, links2.invite);
  for (const c of [a, b]) await c.close();
});
