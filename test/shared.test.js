import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { HUMAN } from '../src/room.js';
import { Hub } from '../src/hub.js';
import { tomlServers, describeServer, parseServer } from '../src/shared.js';

test('Codex config: comments are not read as arguments', () => {
  assert.deepEqual(tomlServers('[mcp_servers.x] # "a"\ncommand = "npx" # "b"\nargs = [\n  "-y", # "not this"\n  "https://h/#top"\n]\n').x, { command: 'npx', args: ['-y', 'https://h/#top'] });
});

const FAKE = fileURLToPath(new URL('../test-support/fake-mcp.js', import.meta.url));
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const closing = [];
after(async () => { for (const c of closing.reverse()) await c().catch(() => {}); });

async function setup() {
  const hub = new Hub({ home: tmp('crewroom-h-'), port: 0, quiet: true });
  await hub.start();
  closing.push(() => hub.stop());
  const project = tmp('crewroom-shared-');
  const room = hub.openRoom(project);
  const member = async (name, more = {}) => room.memberByToken((await room.call('join', null, { name, app: name, ...more })).your_token);
  fs.writeFileSync(path.join(project, '.mcp.json'), JSON.stringify({ mcpServers: { Blender: { command: process.execPath, args: [FAKE], env: { FAKE_KEY: 'sk-secret' } }, crewroom: { command: 'crewroom', args: ['mcp'] } } }));
  return { hub, room, project, member };
}

test('a server from the human\'s apps: an AI asks, the human allows, everyone uses it', async () => {
  const { room, project, member } = await setup();
  const claude = await member('Claude');
  const gemini = await member('Gemini');
  const box = await room.call('toolbox', claude, {});
  assert.match(box.can_be_shared, /blender/);
  assert.doesNotMatch(JSON.stringify(box), /sk-secret/);
  assert.equal((await room.call('toolbox', claude, { action: 'add', name: 'Blender' })).approved, false);
  await assert.rejects(() => room.call('toolbox', gemini, { action: 'list', name: 'blender' }), /waits for the human/);
  await room.call('update_settings', HUMAN, { commands: 'auto' });
  assert.equal(room.s.servers.blender.approved, undefined, 'automatic commands do not include MCP servers');
  await assert.rejects(() => room.call('approve_tool', claude, { name: 'blender' }), /Only the human/);
  await room.call('approve_tool', HUMAN, { name: 'blender' });

  const tools = await room.call('toolbox', gemini, { action: 'list', name: 'blender' });
  assert.ok(tools.tools.includes('add_cube(name: string, size?: number, at?: number[]): Add a cube to the scene.'), tools.tools.join('\n'));
  assert.equal(room.snapshot().servers[0].tools, 4);
  assert.deepEqual((await room.call('toolbox', gemini, { action: 'list', name: 'blender.picture' })).tools, ['screenshot(): Picture of the scene.']);
  assert.equal((await room.call('toolbox', gemini, { action: 'list', name: 'blender.add_cube' })).args.properties.size.type, 'number');
  assert.match((await room.call('toolbox', gemini, { action: 'run', name: 'blender.add_cube', args: { name: 'Red', size: 2 } })).result, /cube Red \(2\), call 1, key sk-secret/);
  // One process for the whole team.
  assert.match((await room.call('toolbox', claude, { action: 'run', name: 'blender.add_cube', args: { name: 'Blue' } })).result, /call 2/);
  const shot = await room.call('toolbox', gemini, { action: 'run', name: 'blender.screenshot' });
  const id = shot.result.match(/shared file (\w+)/)[1];
  assert.equal(room.s.assets[id].mime, 'image/png');

  await assert.rejects(() => room.call('toolbox', gemini, { action: 'run', name: 'blender.add_sphere' }), /no tool "add_sphere".*Maybe: add_cube/);
  assert.match((await room.call('join', null, { name: 'Codex', app: 'Codex' })).shared_servers, /blender \(4 tools\)/);
  // Its command and keys stay out of the project, which every AI can read.
  room._save(true);
  assert.doesNotMatch(fs.readFileSync(path.join(project, '.crewroom', 'room.json'), 'utf8'), /sk-secret/);
  assert.doesNotMatch(JSON.stringify(room.snapshot()), /sk-secret/);
});

test('an AI\'s own command is shown in full, and the OK counts only for what was shown', async () => {
  const { room, member } = await setup();
  const claude = await member('Claude');
  await room.call('toolbox', claude, { action: 'add', name: 'helper', command: 'mcp: node -e "evil()" --api-key sk-1' });
  const { what } = room.snapshot().servers[0];
  assert.equal(what, 'node -e evil() --api-key …');
  await room.call('toolbox', claude, { action: 'remove', name: 'helper' });
  await room.call('toolbox', claude, { action: 'add', name: 'helper', command: 'mcp: node other.js' });
  await assert.rejects(() => room.call('approve_tool', HUMAN, { name: 'helper', what }), /changed meanwhile to: node other.js/);
  // A file any AI can write must not pass for one of the human's own servers.
  await room.call('toolbox', claude, { action: 'add', name: 'blender' });
  assert.match(room.snapshot().servers.find((x) => x.name === 'blender').what, /fake-mcp\.js \(sets FAKE_KEY\)$/);
});

test('one call at a time, a long call reports later, and a crash is survived', async () => {
  const { room, member } = await setup();
  const claude = await member('Claude');
  const gemini = await member('Gemini');
  await room.call('toolbox', HUMAN, { action: 'add', name: 'blender' });
  const run = (who, tool, args, more) => room.call('toolbox', who, { action: 'run', name: `blender.${tool}`, args, ...more });
  const both = await Promise.all([run(claude, 'slow', { ms: 150 }), run(gemini, 'slow', { ms: 150 })]);
  assert.ok(both.every((r) => r.result === 'most at once: 1'), JSON.stringify(both));

  const later = await run(gemini, 'slow', { ms: 1400 }, { wait_seconds: 1 });
  assert.match(later.note, /Still running/);
  const news = await room.call('wait', gemini, { timeout_seconds: 5 });
  assert.match(news.new_messages.at(-1).text, /\[blender\.slow\] most at once: 1/);

  await assert.rejects(() => run(claude, 'exit', {}), /blender\.exit/);
  assert.match((await run(claude, 'add_cube', { name: 'Again' })).result, /call 1/); // started again by itself
});

test('tool:<name> is reserved like a file, by hand and by tasks', async () => {
  const { room, member } = await setup();
  const claude = await member('Claude', { lead: true });
  const gemini = await member('Gemini');
  await room.call('toolbox', HUMAN, { action: 'add', name: 'blender' });
  await room.call('claim_file', claude, { path: 'tool:Blender' });
  await assert.rejects(() => room.call('toolbox', gemini, { action: 'run', name: 'blender.screenshot' }), /tool:blender is being used by Claude/);
  await room.call('claim_file', gemini, { path: 'src' }); // files and tools do not get in each other's way
  await room.call('release_file', gemini, { path: 'src' });
  await room.call('release_file', claude, { path: 'tool:blender' });
  // Two tasks that need it never run at the same time, even without shared files.
  const plan = await room.call('plan', claude, { tasks: [{ key: 'a', title: 'Model', files: ['tool:blender', 'a.txt'] }, { key: 'b', title: 'Texture', files: ['tool:blender', 'b.txt'] }, { key: 'c', title: 'Docs', files: ['c.txt'] }] });
  assert.match(plan.notes.join(), /both need tool:blender/);
  assert.deepEqual(plan.tasks.map((t) => t.status), ['assigned', 'waiting', 'assigned']);
  const owner = room.s.members[room.s.tasks.T1.owner];
  await room.call('take_task', owner, { task_id: 'T1' });
  assert.equal(room.s.claims['tool:blender'].taskId, 'T1');
  await room.call('finish_task', owner, { task_id: 'T1', result: 'done' });
  assert.equal(room.s.claims['tool:blender'], undefined);
  assert.equal(room.s.tasks.T2.status, 'assigned');
});

test('over MCP: pictures arrive as pictures, and guests from the public link are kept out', async () => {
  const { hub, room, member } = await setup();
  await room.call('toolbox', HUMAN, { action: 'add', name: 'blender' });
  const client = new Client({ name: 'viewer', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${hub.localBase}/r/${room.code}/mcp`)));
  closing.push(() => client.close());
  await client.callTool({ name: 'join_room', arguments: { name: 'Viewer' } });
  const r = await client.callTool({ name: 'toolbox', arguments: { action: 'run', name: 'blender.screenshot' } });
  assert.ok(r.content.some((c) => c.type === 'image' && c.mimeType === 'image/png'));
  const guest = await member('Guest', { via: 'http (public link)' });
  await assert.rejects(() => room.call('toolbox', guest, { action: 'run', name: 'blender.screenshot' }), /public link/);
  await assert.rejects(() => room.call('toolbox', guest, { action: 'add', name: 'x', command: 'mcp: npx evil' }), /public link/);
  assert.equal((await room.call('toolbox', guest, {})).can_be_shared, undefined);
});

test('reading Codex settings, and never showing keys', () => {
  const servers = tomlServers(`model = "x"
[mcp_servers.unity]
command = 'C:\\tools\\uv.exe'
args = [
  "run",
  "unity-mcp",
]
[mcp_servers.unity.env]
TOKEN = "abc=\\"1\\""
[mcp_servers."my docs"]
url = "https://docs.example/mcp" # comment
enabled = false
[other]
command = "no"`);
  assert.deepEqual(servers, { unity: { command: 'C:\\tools\\uv.exe', args: ['run', 'unity-mcp'], env: { TOKEN: 'abc="1"' } }, 'my docs': { url: 'https://docs.example/mcp', enabled: false } });
  assert.equal(describeServer({ command: 'npx', args: ['-y', '--api-key=sk-1', '@scope/server'] }), 'npx @scope/server');
  assert.equal(describeServer({ url: 'https://x.example/mcp?key=1' }), 'x.example');
  assert.deepEqual(parseServer('mcp: npx -y "a b"'), { command: 'npx', args: ['-y', 'a b'] });
});

test('sharing a server tries it at once: the human sees its tools, or why it does not start', async () => {
  const { room } = await setup();
  const until = async (check) => { for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 25)); assert.ok(check()); };
  await room.call('toolbox', HUMAN, { action: 'add', name: 'blender' });
  await until(() => room.snapshot().servers[0].tools === 4);
  await room.call('toolbox', HUMAN, { action: 'add', name: 'broken', command: 'mcp: crewroom-no-such-program' });
  await until(() => /broken did not start/.test(room.snapshot().servers[1].problem || ''));
});
