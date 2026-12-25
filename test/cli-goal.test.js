import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cli as run, project } from '../test-support/cli.js';

const cli = async (args) => (await run(args)).stdout;

test('goal and worker commands: add workers, reach a goal, see it, remove one', { timeout: 60_000 }, async () => {
  fs.writeFileSync(path.join(project, 'script.mjs'), `import fs from 'node:fs';
export default async ({ kind, prompt }) => {
  if (kind === 'plan') return /is over/.test(prompt) ? { goal_done: 'The file is there.' } : { tasks: [{ title: 'Make it', files: ['made.txt'] }] };
  fs.writeFileSync('made.txt', 'x');
  return { status: 'done', result: 'made it' };
};\n`);
  await cli(['start']);
  assert.match(await cli(['worker']), /No workers yet[\s\S]*command +Another command-line AI/);
  assert.match(await cli(['worker', 'add', 'command', '--name', 'Robo', '--count', '2', '--command', `node "${fileURLToPath(new URL('../test-support/fake-ai.js', import.meta.url))}"`]), /Added Robo, Robo 2, access: edit/);
  assert.match(await cli(['goal', 'made.txt exists', '--check', 'node -e "fs.statSync(\'made.txt\')"']), /Robo is planning it/);
  let status;
  for (let i = 0; i < 150; i++) {
    status = await cli(['goal']);
    if (/^G1 \[done/.test(status)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.match(status, /G1 \[done, round 1 of 5\] made\.txt exists[\s\S]*check: node -e[\s\S]*T1 \[done\] Make it \(Robo/);
  assert.match(await cli(['worker', 'remove', 'Robo 2']), /Removed Robo 2/);
  await assert.rejects(cli(['goal', 'stop']), /No goal is running/);
});
