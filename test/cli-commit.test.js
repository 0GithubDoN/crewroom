import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cli, run, tmp } from '../test-support/cli.js';

test('crewroom commit stages and commits only the task files in a git repo (lead only)', async (t) => {
  const git = (args, cwd) => run('git', args, { cwd, windowsHide: true });
  const repo = tmp('crewroom-git-');
  await git(['init'], repo);
  await git(['config', 'user.email', 'test@crewroom.local'], repo);
  await git(['config', 'user.name', 'Crewroom Test'], repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'init\n');
  await git(['add', 'base.txt'], repo);
  await git(['commit', '-m', 'initial'], repo);

  await cli(['start', '--name', 'GitRepo', '--json'], { cwd: repo });
  t.after(() => cli(['stop'], { cwd: repo }).catch(() => {}));
  await cli(['join', '--name', 'LeadBot', '--app', 'Claude Code', '--lead'], { cwd: repo });
  await cli(['join', '--name', 'DevBot', '--app', 'Codex'], { cwd: repo });

  const asked = JSON.parse((await cli(['ask', '--as', 'LeadBot', '--to', 'DevBot', '--files', 'feature.js', 'Add feature', '--json'], { cwd: repo })).stdout);
  const taskId = asked.task.id;
  await cli(['take', '--as', 'DevBot', taskId], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'feature.js'), 'export const ok = true;\n');
  fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'do not stage me\n');
  await cli(['done', '--as', 'DevBot', taskId, 'implemented'], { cwd: repo });

  // Non-lead member is refused
  await assert.rejects(cli(['commit', taskId, '--as', 'DevBot'], { cwd: repo }), { stderr: /Only the lead or the human/i });

  // Dry run prints files and message without creating a commit
  const dry = await cli(['commit', taskId, '--dry-run', '--as', 'LeadBot'], { cwd: repo });
  assert.match(dry.stdout, new RegExp(`Message: ${taskId}: Add feature`));
  assert.match(dry.stdout, /feature\.js/);
  assert.doesNotMatch(dry.stdout, /unrelated\.txt/);
  assert.equal((await git(['rev-list', '--count', 'HEAD'], repo)).stdout.trim(), '1');
  assert.doesNotMatch(dry.stderr, /Warning/);

  // Another open task that also lists feature.js gets a warning (stderr) and shared_with (json)
  const other = JSON.parse((await cli(['ask', '--as', 'LeadBot', '--to', 'DevBot', '--files', 'feature.js', 'Tweak feature', '--json'], { cwd: repo })).stdout).task.id;
  const dryShared = await cli(['commit', taskId, '--dry-run', '--as', 'LeadBot'], { cwd: repo });
  assert.match(dryShared.stderr, new RegExp(`Warning: feature\.js also in open ${other}`));
  const dryJson = JSON.parse((await cli(['commit', taskId, '--dry-run', '--json', '--as', 'LeadBot'], { cwd: repo })).stdout);
  assert.deepEqual(dryJson.shared_with.map((x) => [x.task, x.files]), [[other, ['feature.js']]]);

  // Real commit commits ONLY feature.js; unrelated.txt remains untracked
  const committed = JSON.parse((await cli(['commit', taskId, '--as', 'LeadBot', '--json'], { cwd: repo })).stdout);
  assert.equal(committed.committed, true);
  assert.deepEqual(committed.files, ['feature.js']);
  assert.equal(committed.message, `${taskId}: Add feature`);
  assert.equal((await git(['rev-list', '--count', 'HEAD'], repo)).stdout.trim(), '2');
  assert.equal((await git(['log', '-1', '--pretty=%s'], repo)).stdout.trim(), `${taskId}: Add feature`);
  assert.deepEqual((await git(['show', '--name-only', '--pretty='], repo)).stdout.trim().split(/\r?\n/), ['feature.js']);
  assert.match((await git(['status', '--porcelain'], repo)).stdout, /\?\? unrelated\.txt/);

  // Refuses if listed file has no git changes (already committed)
  await assert.rejects(cli(['commit', taskId, '--as', 'LeadBot'], { cwd: repo }), { stderr: /No git changes in feature\.js/i });

  // Refuses in a non-git folder
  const nonGit = tmp('crewroom-nongit-');
  await cli(['start', '--name', 'NoGit', '--json'], { cwd: nonGit });
  t.after(() => cli(['stop'], { cwd: nonGit }).catch(() => {}));
  await cli(['join', '--name', 'LeadBot', '--lead'], { cwd: nonGit });
  await assert.rejects(cli(['commit', 'T1', '--as', 'LeadBot'], { cwd: nonGit }), { stderr: /not a git repository/i });
});
