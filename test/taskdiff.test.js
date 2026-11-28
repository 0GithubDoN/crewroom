import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { diffTask, snapshotTask } from '../src/taskdiff.js';

function fixture(t) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'crewroom-taskdiff-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  return { project, data: path.join(project, '.crewroom') };
}

test('taskdiff counts a small edit in a 2,000-line CRLF checkout like Git', (t) => {
  const { project, data } = fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: project, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', windowsHide: true });
  git('init', '--quiet', '--template=');
  git('config', 'core.autocrlf', 'true');
  const file = 'large.txt';
  const abs = path.join(project, file);
  const lines = Array.from({ length: 2_000 }, (_, index) => `line ${index + 1}`);
  lines[999] = '--old value';
  const write = () => fs.writeFileSync(abs, lines.join('\r\n') + '\r\n');
  write();
  git('add', '--', file);
  git('-c', 'user.name=Crewroom Tests', '-c', 'user.email=crewroom@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Baseline');
  assert.ok(!git('show', `HEAD:${file}`).includes('\r\n'));

  const task = { id: 'T1', files: [file], startedAt: Date.now() };
  snapshotTask(project, data, task);
  lines[999] = '++new value';
  write();
  const modified = new Date(task.startedAt + 1000);
  fs.utimesSync(abs, modified, modified);

  const [added, removed] = git('diff', '--numstat', 'HEAD', '--', file).trim().split('\t').map(Number);
  assert.deepEqual([added, removed], [1, 1]);
  const { changes, diff } = diffTask(project, data, task);
  assert.deepEqual(changes, [{ file, added, removed }]);
  assert.match(diff, /^---old value$/m);
  assert.match(diff, /^\+\+\+new value$/m);
});

test('taskdiff omits line-ending-only changes in a task snapshot', (t) => {
  const { project, data } = fixture(t);
  const file = 'lines.txt';
  const abs = path.join(project, file);
  const task = { id: 'T2', files: [file] };
  fs.writeFileSync(abs, 'first\r\nsecond\r\n');
  snapshotTask(project, data, task);
  fs.writeFileSync(abs, 'first\nsecond\n');
  assert.deepEqual(diffTask(project, data, task), { changes: [], diff: '' });
});

test('taskdiff scopes folder changes and lists concurrent edits separately', (t) => {
  const { project, data } = fixture(t);
  const task = { id: 'T3', files: ['owned'], startedAt: Date.now() };
  const write = (file, text) => {
    const abs = path.join(project, file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
    const modified = new Date(task.startedAt + 1000);
    fs.utimesSync(abs, modified, modified);
  };
  write('owned/remove.txt', 'deleted by the task\n');
  write('owned/peer.txt', 'peer baseline\n');
  snapshotTask(project, data, task);
  fs.unlinkSync(path.join(project, 'owned/remove.txt'));
  write('owned/add.txt', 'created by the task\n');
  write('owned/peer.txt', 'peer edit\n');
  write('outside.txt', 'unknown editor\n');

  const { changes, alsoChanged, diff } = diffTask(project, data, task, { excludedPaths: ['owned/peer.txt'] });
  assert.deepEqual(changes, [{ file: 'owned/add.txt', added: 1, removed: 0 }, { file: 'owned/remove.txt', added: 0, removed: 1 }]);
  assert.deepEqual(alsoChanged, ['outside.txt', 'owned/peer.txt']);
  assert.match(diff, /Also changed \(not by this task\): outside\.txt, owned\/peer\.txt/);
  assert.doesNotMatch(diff, /\+peer edit|\+unknown editor/);
});
