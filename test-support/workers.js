// Rooms with hub-run workers whose "AI" is a script (see fake-ai.js).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Room } from '../src/room.js';
import { AgentRunner } from '../src/agents.js';

const FAKE = `node "${fileURLToPath(new URL('./fake-ai.js', import.meta.url))}"`;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(fn, what, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (fn()) return;
    await sleep(25);
  }
  assert.fail(`timed out waiting for: ${what}`);
}

/** A project whose workers behave as `script` says (see test-support/fake-ai.js). */
export function setup(t, script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crewroom-w-'));
  fs.writeFileSync(path.join(dir, 'script.mjs'), `import fs from 'node:fs';\nexport const sleep = (ms) => new Promise((r) => setTimeout(r, ms));\nexport default ${script.toString()};\n`);
  const room = new Room({ projectRoot: dir });
  room.agents = new AgentRunner(room);
  room.agents.retryMs = 50;
  t.after(() => room.close());
  return {
    dir, room,
    add: (count = 1, more = {}) => room.agents.add({ provider: 'command', command: FAKE, name: 'Worker', count, ...more }),
    runs: () => fs.readFileSync(path.join(dir, '.crewroom', 'runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
    said: (re) => room.s.messages.find((m) => re.test(m.text)),
    member: (name) => room.memberByName(name),
  };
}
