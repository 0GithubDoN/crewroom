import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cli, env, tmp, CLI } from '../test-support/cli.js';

test('crewroom wait --reconnect survives a room stop and start', { timeout: 25_000 }, async (t) => {
  const { spawn } = await import('node:child_process');
  const cwd = tmp('crewroom-reconn-');
  const links = JSON.parse((await cli(['start', '--name', 'Reconn', '--json'], { cwd })).stdout);
  t.after(() => cli(['stop'], { cwd }).catch(() => {}));
  await cli(['join', '--name', 'Alice', '--lead'], { cwd });
  await cli(['join', '--name', 'Watcher'], { cwd });
  await cli(['wait', '--as', 'Watcher', '--timeout', '0'], { cwd });

  const child = spawn(process.execPath, [CLI, 'wait', '--as', 'Watcher', '--room', links.code, '--timeout', '15', '--reconnect'], { cwd, env, windowsHide: true });
  t.after(() => child.kill());
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));

  await new Promise((r) => setTimeout(r, 300));
  await cli(['stop'], { cwd });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(child.exitCode, null, `wait --reconnect should stay alive while stopped (stderr: ${stderr})`);

  await cli(['start', '--json'], { cwd });
  await cli(['say', '--as', 'Alice', '@Watcher back online!'], { cwd });
  const code = await exited;
  assert.equal(code, 0, stderr);
  assert.match(stdout, /@Watcher back online!/);
});
