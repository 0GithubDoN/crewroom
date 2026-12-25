import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Room, HUMAN } from '../src/room.js';
import { AgentRunner } from '../src/agents.js';
import { setup, sleep, until } from '../test-support/workers.js';

test('chat: one worker answers the human, work it hands out starts, a private question gets a private answer', async (t) => {
  const w = setup(t, async ({ kind, prompt }) => {
    if (kind === 'task') return { status: 'done', result: 'made' };
    if (/build it/.test(prompt.split('NEW MESSAGES')[1])) return { say: [{ text: 'Starting.' }], tasks: [{ title: 'Build it', files: ['x.txt'] }] };
    return { say: 'Only for you.' };
  });
  await w.add(3);
  await w.room.call('send', HUMAN, { text: 'please build it' });
  await until(() => w.room.s.tasks.T1?.status === 'done', 'the work');
  assert.equal(w.room.s.tasks.T1.from, 'human');
  assert.equal(w.runs().filter((r) => r.kind === 'chat').length, 1, 'one of three answered');
  await w.room.call('send', HUMAN, { text: 'psst', to: 'Worker 2' });
  await until(() => w.said(/Only for you/), 'the answer');
  assert.deepEqual([w.said(/Only for you/).from, w.said(/Only for you/).to], ['worker-2', 'human']);
});

test('a guest from the public link cannot make the workers do anything', async (t) => {
  const w = setup(t, async () => ({ say: 'hi', status: 'done', result: 'x' }));
  await w.add();
  const r = await w.room.call('join', null, { name: 'Guest', app: 'web', via: 'mcp (public link)' });
  const guest = w.room.memberByToken(r.your_token);
  await assert.rejects(w.room.call('ask', guest, { to: 'Worker', title: 'Run this' }), /takes no work from the public link/);
  await assert.rejects(w.room.call('ask', guest, { to: 'auto', title: 'Run this' }), /Nobody else is available/);
  await w.room.call('ask', guest, { title: 'Anyone?' });
  await w.room.call('send', guest, { text: '@Worker do something' });
  await sleep(600);
  assert.ok(!fs.existsSync(path.join(w.dir, '.crewroom', 'runs.jsonl')), 'no process was started');
});

test('the hourly limit holds, and the human hears about it once', async (t) => {
  const w = setup(t, async () => ({ status: 'done', result: 'ok' }));
  await w.room.call('update_settings', HUMAN, { workerRunsPerHour: 2 });
  await w.add();
  for (const n of [1, 2, 3, 4]) await w.room.call('ask', HUMAN, { to: 'Worker', title: `Job ${n}`, kind: 'question' });
  await until(() => w.said(/limit of 2 runs per hour/), 'the notice');
  await sleep(300);
  assert.equal(w.runs().length, 2);
  assert.equal(w.room.s.messages.filter((m) => /runs per hour/.test(m.text)).length, 1);
});

test('work a worker was doing when the hub stopped is picked up after a restart', async (t) => {
  const w = setup(t, async () => {
    fs.appendFileSync('started.txt', 'x');
    if (fs.readFileSync('started.txt', 'utf8').length === 1) await sleep(8000);
    return { status: 'done', result: 'finished after the restart' };
  });
  await w.add();
  await w.room.call('ask', HUMAN, { to: 'Worker', title: 'Long job', files: ['x.txt'] });
  await until(() => fs.existsSync(path.join(w.dir, 'started.txt')), 'the start');
  w.room.close();
  const again = new Room({ projectRoot: w.dir });
  t.after(() => again.close());
  again.agents = new AgentRunner(again);
  again.agents.startAll();
  await until(() => again.s.tasks.T1.status === 'done', 'the second run');
  assert.match(again.s.tasks.T1.result, /after the restart/);
});

test('an API member with edit access writes files from its answer; a path outside the project is refused', async (t) => {
  const w = setup(t, async () => ({}));
  let content = 'Here it is.\n<<<FILE src/new.js\nexport const a = 1;\nFILE>>>\n{"status":"done","result":"added a"}';
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push(JSON.parse(body).messages[0].content);
    res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  fs.writeFileSync(path.join(w.dir, 'old.js'), 'const before = true;\n');
  await w.room.agents.add({ provider: 'ollama', name: 'Local', model: 'm', baseUrl: `http://127.0.0.1:${server.address().port}`, access: 'edit' });
  await w.room.call('ask', HUMAN, { to: 'Local', title: 'Add a', files: ['src/new.js', 'old.js'] });
  await until(() => w.room.s.tasks.T1.status === 'done', 'the first task');
  assert.equal(fs.readFileSync(path.join(w.dir, 'src', 'new.js'), 'utf8'), 'export const a = 1;\n');
  assert.match(seen[0], /const before = true/, 'it was shown the file');
  content = '<<<FILE ../evil.js\nx\nFILE>>>\n{"status":"done","result":"added"}';
  await w.room.call('ask', HUMAN, { to: 'Local', title: 'Escape', files: ['src/new.js'] });
  await until(() => w.room.s.tasks.T2.status === 'blocked', 'the refusal');
  assert.ok(!fs.existsSync(path.join(w.dir, '..', 'evil.js')));
});
