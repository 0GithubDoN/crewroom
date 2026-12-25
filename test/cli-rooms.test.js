import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cli, env, tmp } from '../test-support/cli.js';

test('CLI agent commands and links leave a stopped room closed until start', async () => {
  const cwd = tmp('crewroom-stopped-cli-');
  const links = JSON.parse((await cli(['start', '--name', 'Stopped Project', '--json'], { cwd })).stdout);
  await cli(['join', '--name', 'Stopped Agent'], { cwd });
  await cli(['stop'], { cwd });

  for (const command of [
    ['status', '--as', 'Stopped Agent'],
    ['wait', '--as', 'Stopped Agent', '--timeout', '0'],
    ['send', '--as', 'Stopped Agent', 'still here?'],
    ['links', '--json'],
    ['invite', '--name', 'Someone'],
  ]) {
    await assert.rejects(cli(command, { cwd }), { stderr: /room is stopped.*crewroom start/i });
    assert.equal((await fetch(links.invite)).status, 404);
  }
  const reopened = JSON.parse((await cli(['start', '--json'], { cwd })).stdout);
  assert.equal(reopened.code, links.code);
  await cli(['status', '--as', 'Stopped Agent'], { cwd });
  await cli(['stop'], { cwd });
});

test('CLI explicit room overrides CREWROOM_URL and rejects a conflicting explicit invite', async () => {
  const first = tmp('crewroom-first-cli-');
  const second = tmp('crewroom-second-cli-');
  const roomA = JSON.parse((await cli(['start', '--name', 'First Project', '--json'], { cwd: first })).stdout);
  const roomB = JSON.parse((await cli(['start', '--name', 'Second Project', '--json'], { cwd: second })).stdout);
  for (const cwd of [first, second]) await cli(['join', '--name', 'Same Agent'], { cwd });
  const cwd = second;
  const flags = ['status', '--as', 'Same Agent', '--room', roomA.code];
  const selected = await cli(flags, { cwd, env: { ...env, CREWROOM_URL: roomB.invite } });
  assert.equal(JSON.parse(selected.stdout).room, 'First Project');
  await assert.rejects(cli([...flags, '--url', roomB.invite], { cwd }), { stderr: /--room does not match --url/ });
  const matching = await cli([...flags, '--url', roomA.invite], { cwd });
  assert.equal(JSON.parse(matching.stdout).room, 'First Project');
  await cli(['stop'], { cwd: first });
  await cli(['stop'], { cwd: second });
});
