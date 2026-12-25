import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { HUMAN } from '../src/room.js';
import { parseAnswer } from '../src/agents.js';
import { failureKind, validModel, withoutWarnings, workerEnv } from '../src/workers.js';
import { setup, until } from '../test-support/workers.js';

test('a goal runs by itself: plan, parallel work, dependencies, a failing check, a second round, done', async (t) => {
  const w = setup(t, async ({ kind, task, prompt }) => {
    if (kind === 'plan') {
      if (/is not reached yet/.test(prompt)) return { tasks: [{ key: 'fix', title: 'Add the end', files: ['end.txt'] }] };
      if (/round \d+ of at most/.test(prompt)) return { goal_done: 'All parts are there.' };
      return { tasks: [
        { key: 'a', title: 'Write part a', files: ['a.txt'] },
        { key: 'b', title: 'Write part b', files: ['b.txt'] },
        { key: 'c', title: 'Join the parts', files: ['c.txt'], after: ['a', 'b'] },
      ] };
    }
    await sleep(800); // long enough to overlap on a busy computer
    const file = prompt.match(/yours to change: (\S+)/)[1];
    fs.writeFileSync(file, file === 'c.txt' ? fs.readFileSync('a.txt', 'utf8') + fs.readFileSync('b.txt', 'utf8') : `${task}\n`);
    return { status: 'done', result: `wrote ${file}`, remember: file === 'a.txt' ? ['Part a holds its task id.'] : [] };
  });
  await w.add(2);
  assert.equal(w.room.leadStatus().name, 'Worker', 'the first worker leads when nobody does');
  await w.room.call('set_goal', HUMAN, { text: 'Three parts and an end', check: 'node -e "require(\'fs\').statSync(\'end.txt\')"' });
  await until(() => w.room.s.goal.status === 'done', 'the goal');
  const g = w.room.s.goal;
  assert.deepEqual([g.round, g.checkFails, g.result], [2, 1, 'All parts are there.']);
  assert.equal(fs.readFileSync(path.join(w.dir, 'c.txt'), 'utf8'), 'T1\nT2\n');
  const run = (id) => w.runs().find((r) => r.task === id);
  assert.ok(run('T1').start < run('T2').end && run('T2').start < run('T1').end, 'a and b ran at the same time');
  assert.ok(run('T3').start >= Math.max(run('T1').end, run('T2').end), 'c waited for both');
  assert.match(run('T3').prompt, /builds on finished work:[\s\S]*wrote a\.txt/);
  assert.match(run('T3').prompt, /Part a holds its task id/);
  assert.deepEqual(w.room.s.tasks.T1.changes.map((c) => c.file), ['a.txt']);
  assert.deepEqual(w.room.s.claims, {}, 'no file stays reserved');
  await until(() => Object.values(w.room.s.members).every((m) => !m.lastAction), 'nobody still says what it was doing');
  assert.equal(w.runs().filter((r) => r.kind === 'plan').length, 4, 'one planner call per round and check, none per task');
  assert.ok(w.said(/Goal reached/));
});

test('a reviewer sends work back, the worker fixes it, then it is approved', async (t) => {
  const w = setup(t, async ({ kind, prompt }) => {
    if (kind === 'review') return /\+two/.test(prompt) ? { verdict: 'approve', rating: 5 } : { verdict: 'changes', note: 'Line two is missing.' };
    fs.appendFileSync('x.txt', /Line two is missing/.test(prompt) ? 'two\n' : 'one\n');
    return { status: 'done', result: 'wrote it' };
  });
  await w.add(2);
  await w.room.call('ask', HUMAN, { to: 'auto', title: 'Write x', files: ['x.txt'], reviewer: 'auto' });
  await until(() => w.room.s.tasks.T1.review?.verdict === 'approve', 'approval');
  assert.equal(fs.readFileSync(path.join(w.dir, 'x.txt'), 'utf8'), 'one\ntwo\n');
  assert.deepEqual([w.room.s.tasks.T1.changesRequested, w.room.s.tasks.T1.changes[0].added], [1, 2]);
  assert.notEqual(w.room.s.tasks.T1.reviewer, w.room.s.tasks.T1.owner);
});

test('a worker that keeps failing is given up on instead of looping', async (t) => {
  const w = setup(t, async () => ({ stderr: 'segmentation fault' }));
  await w.add();
  await w.room.call('ask', HUMAN, { to: 'Worker', title: 'Impossible', files: ['x.txt'] });
  await until(() => w.room.s.tasks.T1.status === 'blocked', 'giving up');
  assert.match(w.room.s.tasks.T1.result, /after 3 tries: segmentation fault/);
  assert.equal(w.runs().length, 3);
  assert.deepEqual(w.room.s.claims, {});
});

test('a plan that is no plan is asked for again at once, with the files in the prompt', async (t) => {
  const w = setup(t, async ({ kind, prompt }) => {
    if (kind === 'task') { fs.writeFileSync('a.txt', 'a'); return { status: 'done', result: 'wrote it' }; }
    if (/is over/.test(prompt)) return { goal_done: 'It is there.' };
    return /could not be used/.test(prompt) ? { tasks: [{ title: 'Write a', files: ['a.txt'] }] } : 'I will now write a.txt myself.';
  });
  fs.writeFileSync(path.join(w.dir, 'README.md'), 'The project about pears.');
  await w.add();
  await w.room.call('set_goal', HUMAN, { text: 'a.txt exists' });
  await until(() => w.room.s.goal.status === 'done', 'the goal');
  const [first, second, , third] = w.runs().map((r) => r.prompt);
  assert.doesNotMatch(first, /about pears/);
  assert.match(second, /about pears/);
  assert.doesNotMatch(third, /about pears/, 'only that one attempt goes without tools');
});

test('"done" before any work is not believed the first time', async (t) => {
  const w = setup(t, async ({ kind, prompt }) => {
    if (kind === 'task') { fs.writeFileSync('a.txt', 'a'); return { status: 'done', result: 'wrote it' }; }
    return /no task of this goal/.test(prompt) ? { tasks: [{ title: 'Write a', files: ['a.txt'] }] } : { goal_done: 'All done.' };
  });
  await w.add();
  await w.room.call('set_goal', HUMAN, { text: 'a.txt exists' });
  await until(() => w.room.s.goal.status === 'done', 'the goal');
  assert.ok(fs.existsSync(path.join(w.dir, 'a.txt')));
});

test('a sign-in problem pauses the worker, tells the human, and its work goes to another one', async (t) => {
  const w = setup(t, async ({ runs }) => (runs.length ? { status: 'done', result: 'ok' } : { stderr: 'Error 401: please log in' }));
  await w.add(2);
  await w.room.call('ask', HUMAN, { to: 'auto', title: 'Do it', files: ['x.txt'] });
  await until(() => w.room.s.tasks.T1.status === 'done', 'the other worker');
  const paused = Object.values(w.room.s.members).filter((m) => m.paused);
  assert.equal(paused.length, 1);
  assert.notEqual(w.room.s.tasks.T1.owner, paused[0].id);
  assert.match(w.said(/cannot work until you fix this/).text, /401: please log in/);
});

test('pausing stops the running process, and resuming starts the task again', async (t) => {
  const w = setup(t, async ({ runs }) => {
    fs.appendFileSync('started.txt', 'x');
    if (fs.readFileSync('started.txt', 'utf8').length === 1) await sleep(8000);
    return { status: 'done', result: `after ${runs.length}` };
  });
  await w.add();
  await w.room.call('ask', HUMAN, { to: 'Worker', title: 'Long job', files: ['x.txt'] });
  await until(() => fs.existsSync(path.join(w.dir, 'started.txt')), 'the start');
  assert.equal(w.room.snapshot().members[0].status, 'working');
  const at = Date.now();
  await w.room.call('control_member', HUMAN, { name: 'Worker', action: 'pause' });
  await until(() => w.room.s.tasks.T1.status === 'assigned', 'the task to go back');
  assert.ok(Date.now() - at < 5000, 'did not wait for the process to end by itself');
  await w.room.call('control_member', HUMAN, { name: 'Worker', action: 'resume' });
  await until(() => w.room.s.tasks.T1.status === 'done', 'the second run');
  assert.equal(w.room.s.tasks.T1.result, 'after 0', 'the first run never got to its end');
});

test('answers: JSON with text around it, in a fence, with line breaks in strings, or none at all', () => {
  assert.deepEqual(parseAnswer('I used {braces} here.\n```json\n{"result":"ok","status":"done"}\n```'), { result: 'ok', status: 'done' });
  assert.deepEqual(parseAnswer('{"result":"line one\nline \\"two\\"",}'), { result: 'line one\nline "two"' });
  assert.deepEqual(parseAnswer('{"result":"first"} then {"result":"last"}'), { result: 'last' });
  assert.deepEqual(parseAnswer('no json, but { a brace'), { text: 'no json, but { a brace' });
  assert.deepEqual(parseAnswer('{}'), {});
  assert.deepEqual(parseAnswer(''), {});
});

test('failures are told apart, model names are checked, and a session\'s own credentials are not passed on', () => {
  assert.equal(failureKind('Your plan has ended or a payment is past due'), 'signin');
  assert.equal(failureKind('429 Too Many Requests'), 'limit');
  assert.equal(failureKind('connection reset'), 'other');
  assert.equal(withoutWarnings('⚠ connectors are disabled because ANTHROPIC_API_KEY is set and takes precedence over your login\n(node:12) [DEP0190] DeprecationWarning: x\nError: no such model\n'), 'Error: no such model');
  assert.equal(withoutWarnings('⚠ unset it to use your login'), '', 'a warning alone is no sign-in problem');
  assert.ok(validModel('ollama/qwen3.5:9b') && !validModel('x" & calc') && !validModel('%PATH%'));
  const before = { ...process.env };
  try {
    Object.assign(process.env, { CLAUDECODE: '1', ANTHROPIC_API_KEY: 'k', CLAUDE_CONFIG_DIR: 'd' });
    const env = workerEnv();
    assert.deepEqual([env.CLAUDECODE, env.ANTHROPIC_API_KEY, env.CLAUDE_CONFIG_DIR], [undefined, undefined, 'd']);
    delete process.env.CLAUDECODE;
    delete process.env.CLAUDE_CODE_ENTRYPOINT;
    assert.equal(workerEnv().ANTHROPIC_API_KEY, 'k', 'a key the user set themself stays');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
    Object.assign(process.env, before);
  }
});
