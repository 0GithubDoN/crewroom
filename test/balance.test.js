import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Room, HUMAN } from '../src/room.js';

const rooms = [];
after(() => rooms.forEach((r) => r.close()));
async function setup(...names) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crewroom-balance-'));
  const room = new Room({ projectRoot: dir });
  rooms.push(room);
  const members = [];
  for (const [i, name] of names.entries()) members.push(room.memberByToken((await room.call('join', null, { name, app: name, lead: i === 0 })).your_token));
  for (const m of members) await room.call('wait', m, { timeout_seconds: 0 });
  return { room, dir, members, tasks: room.s.tasks };
}
/** As the MCP tool does it. */
const wait = (room, m, seconds = 2) => room.call('wait', m, { timeout_seconds: seconds, text_digest: true });
const older = (t, ms) => { t.updatedAt -= ms; };
const settled = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test('a delivered task is started and its files reserved, without a separate take', async () => {
  const { room, members: [claude, gemini], tasks } = await setup('Claude', 'Gemini');
  await room.call('ask', claude, { to: 'Gemini', title: 'Parser', files: ['src/parser.js'] });
  const news = await wait(room, gemini);
  assert.match(news.guidance, /^T1 is started for you and its files are reserved/);
  assert.equal(tasks.T1.status, 'in_progress');
  assert.equal(room.s.claims['src/parser.js'].taskId, 'T1');
  const { startedAt } = tasks.T1;
  assert.match((await room.call('take_task', gemini, { task_id: 'T1' })).note, /Already yours/); // harmless if it takes it anyway
  assert.equal(tasks.T1.startedAt, startedAt);
  assert.equal((await wait(room, gemini, 0)).your_tasks.length, 0, 'not reported again as changed');
});

test('a file somebody else is editing: the task is not started behind their back', async () => {
  const { room, members: [claude, gemini], tasks } = await setup('Claude', 'Gemini');
  await room.call('claim_file', claude, { path: 'a.js' });
  await room.call('ask', claude, { to: 'Gemini', title: 'Edit a', files: ['a.js'] });
  assert.doesNotMatch((await wait(room, gemini)).guidance, /started for you/);
  assert.equal(tasks.T1.status, 'assigned');
});

test('work queued behind a busy AI goes to whoever is free, and the first one is told', async () => {
  const { room, members: [claude, gemini, codex], tasks } = await setup('Claude', 'Gemini', 'Codex');
  codex.status = 'away';
  await room.call('plan', claude, { tasks: [{ key: 'a', title: 'A', files: ['a'], to: 'auto' }, { key: 'b', title: 'B', files: ['b'], to: 'auto' }] });
  assert.ok([tasks.T1, tasks.T2].every((t) => t.to === 'gemini'));
  await wait(room, gemini); // T1 starts, T2 waits behind it
  codex.status = 'online';
  assert.equal((await wait(room, codex, 0.1)).new_messages.length, 0, 'not in the first seconds');
  older(tasks.T2, 30_000);
  const news = await wait(room, codex);
  assert.match(news.new_messages.at(-1).text, /T2.*\n.*Gemini is not getting to it, so it is yours now/);
  assert.equal(tasks.T2.owner, 'codex');
  const done = await room.call('finish_task', gemini, { task_id: 'T1', result: 'ok' });
  assert.equal(done.moved, 'No longer yours: T2 (Codex does it).');
  assert.doesNotMatch(done.next || '', /started already/);
});

test('finishing one task starts the next one it already read about', async () => {
  const { room, members: [claude, gemini], tasks } = await setup('Claude', 'Gemini');
  await room.call('plan', claude, { tasks: [{ key: 'a', title: 'A', to: 'Gemini' }, { key: 'b', title: 'B', to: 'Gemini' }] });
  await wait(room, gemini);
  assert.match((await room.call('finish_task', gemini, { task_id: 'T1', result: 'ok' })).next, /started already: T2 B/);
  assert.equal(tasks.T2.status, 'in_progress');
});

test('work given to one AI by name stays with it', async () => {
  const { room, members: [claude, gemini, codex], tasks } = await setup('Claude', 'Gemini', 'Codex');
  await room.call('plan', claude, { tasks: [{ key: 'a', title: 'A', to: 'Gemini' }, { key: 'b', title: 'B', to: 'Gemini' }] });
  await wait(room, gemini);
  older(tasks.T2, 3_600_000);
  await wait(room, codex, 0.1);
  assert.equal(tasks.T2.owner, 'gemini');
});

test('an open task goes to one free AI instead of waking everybody', async () => {
  const { room, members: [claude, gemini, codex], tasks } = await setup('Claude', 'Gemini', 'Codex');
  const waits = [wait(room, gemini, 3), wait(room, codex, 1.5)];
  await settled();
  await room.call('ask', HUMAN, { title: 'Fix the typo' });
  assert.equal(tasks.T1.to, 'gemini');
  const [a, b] = await Promise.all(waits);
  assert.equal(a.new_messages.length, 1);
  assert.equal(b.new_messages.length, 0);
  // Nobody free: it stays open, and the first one to ask for news gets it at once.
  await room.call('ask', HUMAN, { title: 'Another' });
  assert.equal(tasks.T2.status, 'open');
  assert.match((await wait(room, codex)).guidance, /T2 is started for you/);
  assert.ok(claude);
});

test('an AI with work of its own is not told about other open tasks', async () => {
  const { room, members: [, gemini, codex], tasks } = await setup('Claude', 'Gemini', 'Codex');
  await room.call('ask', HUMAN, { title: 'One' });
  await room.call('ask', HUMAN, { title: 'Two' });
  const a = await wait(room, gemini);
  assert.deepEqual(a.new_messages.map((m) => m.task_id), ['T1']);
  assert.deepEqual((await wait(room, codex)).new_messages.map((m) => m.task_id), ['T2']);
  await room.call('ask', HUMAN, { title: 'Three' });
  assert.equal((await wait(room, gemini, 0.1)).new_messages.length, 0);
  await room.call('finish_task', gemini, { task_id: 'T1', result: 'ok' });
  assert.match((await wait(room, gemini)).guidance, /T3 is started for you/);
  assert.equal(tasks.T3.owner, 'gemini');
});

test('an AI that vanished in the middle: someone else finishes its task from what is there', async () => {
  const { room, dir, members: [claude, gemini, codex], tasks } = await setup('Claude', 'Gemini', 'Codex');
  codex.status = 'away';
  fs.writeFileSync(path.join(dir, 'a.js'), 'one\n');
  await room.call('ask', claude, { to: 'auto', title: 'A', files: ['a.js'] });
  await wait(room, gemini);
  fs.writeFileSync(path.join(dir, 'a.js'), 'one\ntwo\n');
  codex.status = 'online';
  gemini.chat = 'c1';
  room.chatEnded('c1'); // its app was closed
  assert.equal(room.memberStatus(gemini), 'offline');
  older(tasks.T1, 10 * 60_000);
  room._rescue();
  assert.equal(tasks.T1.owner, 'gemini', 'time for the human to open a new chat for it');
  gemini.chatEnded -= 4 * 60_000;
  gemini.lastSeen = gemini.chatEnded;
  gemini.paused = { by: 'human' };
  room._rescue();
  assert.equal(tasks.T1.owner, 'gemini', 'a paused AI keeps what it started');
  gemini.paused = null;
  room._rescue();
  assert.equal(tasks.T1.owner, 'codex');
  assert.match(room.s.messages.at(-1).text, /Gemini left it unfinished/);
  await wait(room, codex);
  fs.writeFileSync(path.join(dir, 'a.js'), 'one\ntwo\nthree\n');
  await room.call('finish_task', codex, { task_id: 'T1', result: 'ok' });
  assert.equal(tasks.T1.changes[0].file, 'a.js');
});

test('the lead hears once that somebody has nothing to do while others work', async () => {
  const { room, members: [claude, gemini, codex], tasks } = await setup('Claude', 'Gemini', 'Codex');
  await room.call('ask', HUMAN, { to: 'Claude', title: 'Big thing' });
  const idle = [wait(room, gemini, 1), wait(room, codex, 1)];
  const taken = await room.call('take_task', claude, { task_id: 'T1' });
  assert.match(taken.idle_teammates, /Gemini, Codex have nothing to do/);
  const notes = () => room.s.messages.filter((m) => /nothing to do while Claude does T1/.test(m.text));
  room._balance();
  assert.equal(notes().length, 0);
  for (const m of [gemini, codex]) m._idleSince = Date.now() - 61_000;
  room._balance();
  room._balance();
  assert.equal(notes().length, 1);
  assert.equal(notes()[0].to, 'claude');
  await Promise.all(idle);
  // With nothing running there is nothing to share, so nobody is woken.
  await room.call('finish_task', claude, { task_id: 'T1', result: 'ok' });
  room._idleNoteAt = 0;
  const again = wait(room, gemini, 0.3);
  gemini._idleSince = Date.now() - 61_000;
  room._balance();
  assert.equal(notes().length, 1);
  await again;
  assert.ok(tasks);
});

test('work without a check gets a second look, but only from someone with nothing to do', async () => {
  const { room, dir, members: [claude, gemini, codex], tasks } = await setup('Claude', 'Gemini', 'Codex');
  const change = async (id, more = {}) => {
    await room.call('ask', HUMAN, { to: 'Gemini', title: `Change ${id}`, files: [`${id}.js`], ...more });
    await wait(room, gemini);
    fs.writeFileSync(path.join(dir, `${id}.js`), 'x\n');
    await room.call('finish_task', gemini, { task_id: id, result: 'ok' });
  };
  await change('T1'); // nobody is free
  assert.equal(tasks.T1.reviewer, undefined);
  let listening = wait(room, codex, 3);
  await settled();
  await change('T2');
  assert.equal(tasks.T2.reviewer, 'codex');
  assert.match((await listening).new_messages[0].text, /T2 · review for Codex/);
  await room.call('review_task', codex, { task_id: 'T2', verdict: 'approve' });
  await room.call('update_settings', HUMAN, { crossReview: false });
  listening = wait(room, codex, 0.5);
  await settled();
  await change('T3');
  assert.equal(tasks.T3.reviewer, undefined);
  await listening;
  assert.ok(claude);
});

test('a review stuck with a busy reviewer moves to a free AI', async () => {
  const { room, members: [claude, gemini, codex, cursor], tasks } = await setup('Claude', 'Gemini', 'Codex', 'Cursor');
  await room.call('plan', claude, { tasks: [{ key: 'a', title: 'A', to: 'Gemini', reviewer: 'Codex' }, { key: 'b', title: 'B', to: 'Cursor', after: ['a'] }, { key: 'c', title: 'C', to: 'Codex' }] });
  await wait(room, gemini);
  await wait(room, codex);
  await room.call('finish_task', gemini, { task_id: 'T1', result: 'ok' });
  assert.equal(tasks.T2.status, 'waiting');
  tasks.T1.reviewAskedAt -= 100_000;
  assert.match((await wait(room, cursor)).new_messages.at(-1).text, /T1 · review for Cursor/);
  await room.call('review_task', cursor, { task_id: 'T1', verdict: 'approve' });
  assert.equal(tasks.T2.status, 'assigned');
});
