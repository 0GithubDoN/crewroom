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

test('after the computer slept, or the hub was off, everyone keeps the work it had', async (t) => {
  const { room, dir, members: [, gemini], tasks } = await setup('Claude', 'Gemini', 'Codex');
  await room.call('ask', HUMAN, { title: 'Long job' });
  await wait(room, gemini);
  assert.equal(tasks.T1.owner, 'gemini');
  room._tick();
  const real = Date.now;
  let later = 45 * 60_000;
  t.mock.method(Date, 'now', () => real() + later);
  room._tick();
  assert.equal(tasks.T1.owner, 'gemini', 'just woke up');
  for (let i = 0; i < 10; i++) { later += 15_000; room._tick(); }
  assert.equal(tasks.T1.owner, 'gemini');
  for (let i = 0; i < 4; i++) { later += 15_000; room._tick(); }
  assert.equal(tasks.T1.owner, null, 'it did not come back: free for somebody else');

  room._claimed = null;
  tasks.T1.owner = tasks.T1.to = 'gemini';
  tasks.T1.status = 'in_progress';
  room._save(true);
  room.close();
  later += 45 * 60_000;
  const again = new Room({ projectRoot: dir });
  rooms.push(again);
  again._tick();
  assert.equal(again.s.tasks.T1.owner, 'gemini', 'the hub was just started');
});

test('an AI that still changes its files keeps its task, however long the room hears nothing', async (t) => {
  const { room, dir, members: [, gemini], tasks } = await setup('Claude', 'Gemini');
  await room.call('ask', HUMAN, { title: 'Big file', files: ['big.js'] });
  await wait(room, gemini);
  const real = Date.now;
  let later = 0;
  t.mock.method(Date, 'now', () => real() + later);
  const work = (minutes) => { for (let i = 0; i < minutes * 4; i++) { later += 15_000; room._tick(); } };
  work(29);
  fs.writeFileSync(path.join(dir, 'big.js'), 'x');
  fs.utimesSync(path.join(dir, 'big.js'), Date.now() / 1000, Date.now() / 1000);
  work(10);
  assert.equal(tasks.T1.owner, 'gemini');
  work(10);
  assert.equal(tasks.T1.owner, null);
});

test('a notice about what an AI did itself does not wake it', async () => {
  const { room, members: [claude, gemini] } = await setup('Claude', 'Gemini');
  await room.call('set_brief', claude, { brief: 'New brief' });
  assert.equal((await wait(room, claude, 0.1)).new_messages.length, 0);
  assert.match((await wait(room, gemini)).new_messages[0].text, /New brief/);
});

test('a reviewer that is reading the change keeps the review; one that never answers loses it', async (t) => {
  const { room, members: [claude, gemini, codex, cursor], tasks } = await setup('Claude', 'Gemini', 'Codex', 'Cursor');
  const real = Date.now;
  let later = 0;
  t.mock.method(Date, 'now', () => real() + later);
  await room.call('plan', claude, { tasks: [{ title: 'A', to: 'Gemini', reviewer: 'Codex' }] });
  await wait(room, gemini);
  await room.call('finish_task', gemini, { task_id: 'T1', result: 'ok' });
  later += 1000;
  assert.match((await wait(room, codex)).new_messages.at(-1).text, /review for Codex/);
  later += 5 * 60_000;
  assert.equal((await wait(room, cursor, 0.1)).new_messages.length, 0);
  assert.equal(tasks.T1.reviewer, 'codex');
  later += 6 * 60_000;
  assert.match((await wait(room, cursor)).new_messages.at(-1).text, /review for Cursor/);
  assert.match(JSON.stringify(await wait(room, codex, 0.1)), /No longer yours: the review of T1/);
});

test('the files of a task stay reserved until its check is over', async () => {
  const { room, members: [claude, gemini], tasks } = await setup('Claude', 'Gemini');
  await room.call('update_settings', HUMAN, { commands: 'auto' });
  await room.call('ask', claude, { to: 'Gemini', title: 'A', files: ['a.js'], check: 'node -e "setTimeout(()=>process.exit(1),700)"' });
  await wait(room, gemini);
  await room.call('finish_task', gemini, { task_id: 'T1', result: 'ok' });
  assert.equal(tasks.T1.status, 'checking');
  await assert.rejects(room.call('claim_file', claude, { path: 'a.js' }), /Gemini/);
  while (tasks.T1.status === 'checking') await settled(50);
  assert.equal(room.s.claims['a.js'].taskId, 'T1', 'failed: back with Gemini, file and all');
  tasks.T1.check = 'node -e 0';
  await room.call('finish_task', gemini, { task_id: 'T1', result: 'fixed' });
  while (tasks.T1.status === 'checking') await settled(50);
  assert.equal(tasks.T1.status, 'done');
  assert.equal(room.s.claims['a.js'], undefined);
});

test('work given to one AI by name goes back to the team when that AI is removed or does not come back', async (t) => {
  const { room, members: [claude, gemini, codex], tasks } = await setup('Claude', 'Gemini', 'Codex');
  await room.call('ask', claude, { to: 'Gemini', title: 'A', files: ['a.js'] });
  await wait(room, gemini);
  assert.equal(tasks.T1.owner, 'gemini');
  await room.call('kick', HUMAN, { name: 'Gemini' });
  assert.notEqual(tasks.T1.owner, 'gemini');
  assert.equal(room.s.claims['a.js'], undefined);
  assert.match((await wait(room, codex)).guidance, /T1 is started for you/);

  await room.call('finish_task', codex, { task_id: 'T1', result: 'ok' });
  await room.call('ask', claude, { to: 'Codex', title: 'B' });
  await wait(room, codex);
  room.chatEnded(codex.chat = 'c1');
  const real = Date.now;
  let later = 5 * 60_000;
  t.mock.method(Date, 'now', () => real() + later);
  room._rescue();
  assert.equal(tasks.T2.owner, 'codex');
  later += 6 * 60_000;
  room._rescue();
  assert.notEqual(tasks.T2.owner, 'codex');
});

test('a following task is told which files changed and what is new in them', async () => {
  const { room, dir, members: [claude, gemini, codex] } = await setup('Claude', 'Gemini', 'Codex');
  fs.writeFileSync(path.join(dir, 'math.js'), 'export function old(a) {\n  return a;\n}\n');
  await room.call('plan', claude, { tasks: [{ key: 'a', title: 'Add sum', to: 'Gemini', files: ['math.js'] }, { key: 'b', title: 'Use it', to: 'Codex', after: ['a'] }] });
  await wait(room, gemini);
  fs.appendFileSync(path.join(dir, 'math.js'), 'export async function sum(a, { b }) {\n  const inner = 1;\n  return a + b;\n}\nexport const twice = (x) => x * 2;\nclass Store extends Map {\n}\n');
  await room.call('finish_task', gemini, { task_id: 'T1', result: 'sum is there' });
  if (room.s.tasks.T1.reviewer) await room.call('review_task', claude, { task_id: 'T1', verdict: 'approve' });
  const text = (await wait(room, codex)).new_messages.at(-1).text;
  assert.match(text, /sum is there\n  Changed: math\.js\. New or changed: export async function sum\(a, \{ b \}\); export const twice = \(x\); class Store extends Map/);
  assert.doesNotMatch(text, /inner|function old/);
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

test('a reviewer who is reading keeps the review, a silent one loses it and is told who has it now', async (t) => {
  const { room, members: [claude, gemini, codex, cursor], tasks } = await setup('Claude', 'Gemini', 'Codex', 'Cursor');
  let later = 0;
  const real = Date.now;
  t.mock.method(Date, 'now', () => real() + later);
  await room.call('plan', claude, { tasks: [{ key: 'a', title: 'A', to: 'Gemini', reviewer: 'Codex' }] });
  await wait(room, gemini);
  await room.call('finish_task', gemini, { task_id: 'T1', result: 'ok' });
  later += 1000;
  await wait(room, codex);
  cursor.paused = claude.paused = true; // nobody listens; only the regular look for lost work can move it
  const pass = (minutes) => { for (let i = 0; i < minutes * 4; i++) { later += 15_000; room._tick(); } };
  pass(8);
  assert.equal(tasks.T1.reviewer, 'codex', 'still reading after 8 minutes');
  cursor.paused = false;
  cursor.lastSeen = Date.now();
  pass(3);
  assert.equal(tasks.T1.reviewer, 'cursor');
  assert.match(JSON.stringify(await wait(room, codex, 0)), /No longer yours: the review of T1 \(Cursor does it\)/);
});

test('an AI that went on without its old chat counts as present', async () => {
  const { room, dir, members: [claude, gemini], tasks } = await setup('Claude', 'Gemini');
  await room.call('ask', claude, { to: 'Gemini', title: 'Edit', files: ['a.js'] });
  await wait(room, gemini);
  assert.equal(tasks.T1.status, 'in_progress');
  fs.writeFileSync(path.join(dir, 'a.js'), 'x');
  const long = Date.now() - 40 * 60_000;
  Object.assign(gemini, { chatEnded: long - 60_000, lastSeen: long }); // the chat ended first, the command line went on
  tasks.T1.updatedAt = long;
  room._rescue();
  assert.equal(tasks.T1.owner, 'gemini', 'it is editing the file right now');
});

test('waking the computer up does not make the lead look away', async (t) => {
  const { room, members: [claude] } = await setup('Claude', 'Gemini');
  let later = 0;
  const real = Date.now;
  t.mock.method(Date, 'now', () => real() + later);
  const away = () => room.s.messages.filter((m) => /seems to be away/.test(m.text)).length;
  room._tick();
  later += 3 * 3600_000; // asleep
  room._tick();
  assert.equal(away(), 0);
  for (let i = 0; i < 4 * (room.s.settings.leadAwayMinutes + 1); i++) { later += 15_000; room._tick(); }
  assert.equal(away(), 1, 'but it is said when the lead really does not come back');
  assert.ok(claude);
});

test('work of a removed AI never goes back to it: failed check, changes requested', async () => {
  const { room, members: [claude, gemini, codex], tasks } = await setup('Claude', 'Gemini', 'Codex');
  await room.call('update_settings', HUMAN, { commands: 'auto' });
  await room.call('ask', claude, { to: 'Gemini', title: 'A', files: ['a.js'], check: `node -e "setTimeout(()=>{console.log('broken');process.exit(1)},400)"` });
  await wait(room, gemini);
  await room.call('finish_task', gemini, { task_id: 'T1', result: 'ok' });
  assert.equal(tasks.T1.status, 'checking');
  await room.call('ask', claude, { to: 'Codex', title: 'B' });
  await wait(room, codex);
  await room.call('finish_task', codex, { task_id: 'T2', result: 'ok' });
  await room.call('kick', HUMAN, { name: 'Gemini' });
  assert.equal(room.s.claims['a.js']?.taskId, 'T1', 'reserved until the check is over');
  for (let i = 0; i < 60 && tasks.T1.status === 'checking'; i++) await settled(100);
  assert.ok(tasks.T1.owner !== 'gemini' && ['open', 'assigned'].includes(tasks.T1.status), `${tasks.T1.status} ${tasks.T1.owner}`);
  assert.ok(Object.values(room.s.claims).every((c) => c.memberId !== 'gemini'));
  assert.match(room.s.messages.filter((m) => m.taskId === 'T1').at(-1).text, /Gemini left it unfinished[\s\S]*broken/);
  await room.call('kick', HUMAN, { name: 'Codex' });
  await room.call('review_task', claude, { task_id: 'T2', verdict: 'changes', note: 'Line two is missing.' });
  assert.notEqual(tasks.T2.owner, 'codex');
  assert.match(room.s.messages.filter((m) => m.taskId === 'T2').at(-1).text, /Line two is missing/);
});

test('nobody is woken by a notice about what it just did itself, everyone else is', async () => {
  const { room, members: [claude, gemini] } = await setup('Claude', 'Gemini', 'Codex');
  for (const [text, act] of [
    [/Chapter 2 started/, () => room.call('new_chapter', claude, { summary: 'So far so good.' })],
    [/Decision by Claude/, () => room.call('remember', claude, { text: 'Money is whole cents.', kind: 'decision' })],
    [/Room paused/, () => room.call('pause', claude, {})],
    [/Room resumed/, () => room.call('pause', claude, { paused: false })],
    [/Codex was paused/, () => room.call('control_member', claude, { name: 'Codex', action: 'pause' })],
    [/Codex was removed/, () => room.call('kick', claude, { name: 'Codex' })],
    [/Gemini is now the lead/, () => room.call('set_lead', claude, { name: 'Gemini' })],
  ]) {
    await wait(room, claude, 0);
    await wait(room, gemini, 0);
    await act();
    const own = (await wait(room, claude, 0)).new_messages.map((m) => m.text).join();
    assert.doesNotMatch(own, text);
    assert.match((await wait(room, gemini, 0)).new_messages.map((m) => m.text).join(), text);
  }
});
