import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Hub } from '../src/hub.js';
import { runningHub } from '../src/client.js';
import { askHub } from '../src/lock.js';
import { FIRST_PROJECT_PORT } from '../src/ports.js';
import { hubFile, readJson, writeJson } from '../src/util.js';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const hubs = [];
const start = async (home, options = {}) => {
  const hub = new Hub({ home, port: 0, quiet: true, ...options });
  await hub.start();
  hubs.push(hub);
  return hub;
};
const open = async (hub, project) => {
  const room = hub.openRoom(project);
  await hub.ports.add(room.projectRoot, room.code);
  return room;
};
// A new connection each time: a restarted hub does not know the pooled ones.
const get = (url) => fetch(url, { headers: { connection: 'close' } });
const portOf = (hub, room) => Number(new URL(hub.links(room).invite).port);
const occupy = (port) => new Promise((resolve, reject) => {
  const s = net.createServer((c) => c.destroy()).once('error', reject);
  s.listen(port, '127.0.0.1', () => resolve(s));
});
const freePort = async () => {
  const s = await occupy(0);
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
};
const until = async (check, what) => {
  for (let i = 0; i < 160; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(what);
};
after(() => Promise.all(hubs.map((h) => h.stop().catch(() => {}))));

test('every project has its own port and keeps it, whatever opens first', async () => {
  const home = tmp('crewroom-ports-');
  const [a, b] = [tmp('crewroom-pa-'), tmp('crewroom-pb-')];
  let hub = await start(home);
  for (const p of [a, b]) await open(hub, p);
  const before = [a, b].map((p) => portOf(hub, hub.roomForFolder(p)));
  assert.notEqual(before[0], before[1]);
  assert.ok(!before.includes(hub.port));
  // The project's port serves its own room, without naming it.
  const health = await (await get(`http://127.0.0.1:${before[1]}/health`)).json();
  assert.equal(health.room, hub.roomForFolder(b).code);
  assert.match(await (await get(`http://127.0.0.1:${before[0]}/join`)).text(), new RegExp(hub.roomForFolder(a).code));
  // The main port still reaches every room, so older links keep working.
  assert.equal((await get(`${hub.localBase}/r/${hub.roomForFolder(a).code}/join`)).status, 200);

  hub.closeRoom(hub.roomForFolder(a).code);
  await hub.stop();
  hub = await start(home);
  assert.equal(portOf(hub, hub.roomForFolder(b)), before[1]);
  assert.equal((await get(`http://127.0.0.1:${before[0]}/join`)).status, 404); // stopped, but its port is held
  await open(hub, a);
  assert.equal(portOf(hub, hub.roomForFolder(a)), before[0]);
});

test('a project that was moved keeps its port; a copy gets its own port and code', async () => {
  const home = tmp('crewroom-ports-');
  const parent = tmp('crewroom-move-');
  const [first, moved, copy] = ['first', 'moved', 'copy'].map((n) => path.join(parent, n));
  fs.mkdirSync(first);
  const hub = await start(home);
  const room = await open(hub, first);
  const port = portOf(hub, room);
  const { code } = room;
  hub.closeRoom(code);
  // Its port stays held while the room is stopped, and says so.
  const stopped = await get(`http://127.0.0.1:${port}/r/${code}/join`);
  assert.equal(stopped.status, 404);
  assert.match(await stopped.text(), /is stopped.*crewroom start/);
  fs.renameSync(first, moved);
  const again = await open(hub, moved);
  assert.equal(again.code, code);
  assert.equal(portOf(hub, again), port);

  // Two calls at once after another move: still one entry on one port.
  hub.closeRoom(code);
  const third = path.join(parent, 'third');
  fs.renameSync(moved, third);
  await Promise.all([hub.ports.add(third, code), hub.ports.add(third, code)]);
  assert.deepEqual(hub.ports.held.filter((x) => x.port === port).map((x) => [x.project, x.listening]), [[third, true]]);
  await hub.ports._release(hub.ports._find(third));
  fs.renameSync(third, moved);
  const again2 = await open(hub, moved);
  assert.equal(portOf(hub, again2), port);

  fs.cpSync(moved, copy, { recursive: true });
  const other = await open(hub, copy);
  assert.notEqual(other.code, code);
  assert.notEqual(other.adminKey, again2.adminKey);
  assert.notEqual(portOf(hub, other), port);
  assert.equal(hub.room(code), again2);
});

test('another program on the project port: the room stays reachable and goes back to its port, never to a new one', async () => {
  const home = tmp('crewroom-ports-');
  const project = tmp('crewroom-pa-');
  let hub = await start(home);
  const first = await open(hub, project);
  const port = portOf(hub, first);
  await hub.stop();
  const squatter = await occupy(port);
  hub = await start(home);
  const room = hub.roomForFolder(project);
  let links = hub.links(room);
  assert.equal(links.port, port);
  assert.equal(links.port_blocked, true);
  assert.equal((await get(links.invite)).status, 200); // through the main port meanwhile
  await new Promise((r) => squatter.close(r));
  await until(() => !hub.links(room).port_blocked, 'it took its port back');
  links = hub.links(room);
  assert.equal(Number(new URL(links.invite).port), port);
  assert.equal((await get(links.invite)).status, 200);
});

test('new projects never get a port that belongs to a closed project', async () => {
  const home = tmp('crewroom-ports-');
  const closed = tmp('crewroom-pa-');
  fs.mkdirSync(path.join(closed, '.crewroom'));
  fs.writeFileSync(path.join(closed, '.crewroom', 'room.json'), '{}');
  writeJson(path.join(home, 'ports.json'), [{ port: FIRST_PROJECT_PORT, project: closed, code: 'AAAA-BBBB-CCCC' }]);
  const hub = await start(home, { port: await freePort() });
  const room = await open(hub, tmp('crewroom-pb-'));
  assert.ok(portOf(hub, room) > FIRST_PROJECT_PORT);
});

test('only one hub runs per home folder, even when hub.json is missing or wrong', async () => {
  const home = tmp('crewroom-ports-');
  const port = await freePort();
  const hub = await start(home, { port });
  const second = () => new Hub({ home, port, quiet: true }).start();
  await assert.rejects(second, { code: 'HUB_RUNNING' });
  fs.rmSync(hubFile(home));
  await assert.rejects(second, { code: 'HUB_RUNNING' });
  assert.equal((await runningHub(home)).hubId, hub.id);
  // Overwritten by something else: whoever asks gets the real hub, and the file is right again.
  writeJson(hubFile(home), { port: 1, hubId: 'gone', key: 'x' });
  assert.equal((await runningHub(home)).hubId, hub.id);
  assert.equal(readJson(hubFile(home)).key, hub.key);
  await hub.stop();
  assert.equal(await askHub(home), null);
  assert.equal(await runningHub(home), null);
});

test('two hubs started at the same moment: exactly one wins', async () => {
  const home = tmp('crewroom-ports-');
  const port = await freePort();
  const results = await Promise.allSettled(Array.from({ length: 4 }, () => start(home, { port })));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.ok(results.filter((r) => r.status === 'rejected').every((r) => r.reason.code === 'HUB_RUNNING'));
});

test('a restart waits for the old hub to let go of the port instead of moving on', async () => {
  const home = tmp('crewroom-ports-');
  const port = await freePort();
  const old = await start(home, { port });
  const stopping = old.stop();
  const next = await start(home, { port });
  await stopping;
  assert.equal(next.port, port);
});

test('an older hub without the lock that has our rooms open is never joined by a second one', async () => {
  const home = tmp('crewroom-ports-');
  const project = tmp('crewroom-pa-');
  const once = await start(home);
  const { code } = once.openRoom(project);
  await once.stop();
  const old = http.createServer((req, res) => {
    if (req.url === '/health') return res.end(JSON.stringify({ app: 'crewroom', version: '1.0.3', hubId: 'unknown' }));
    res.statusCode = req.url === `/r/${code}/join` ? 200 : 404;
    res.end('');
  });
  await new Promise((r) => old.listen(0, '127.0.0.1', r));
  await assert.rejects(() => new Hub({ home, port: old.address().port, quiet: true }).start(), /older Crewroom \(1\.0\.3\)/);
  old.closeAllConnections();
  await new Promise((r) => old.close(r));
});
