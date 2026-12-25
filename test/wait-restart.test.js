import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { runningHub } from '../src/client.js';
import { hubFile, VERSION, writeJson } from '../src/util.js';

const cliPath = fileURLToPath(new URL('../bin/crewroom.js', import.meta.url));
const exec = promisify(execFile);

async function until(check, message) {
  const deadline = performance.now() + 4_000;
  while (performance.now() < deadline) {
    if (await check()) return;
    await delay(40);
  }
  assert.fail(message);
}

test('a CLI background wait survives a hub restart, and the project keeps its own port', { timeout: 40_000 }, async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'crewroom-wait-restart-'));
  const home = path.join(project, 'test-home');
  const env = {
    ...process.env, CREWROOM_HOME: home, CREWROOM_PORT: '0',
    CREWROOM_URL: '', CREWROOM_NO_UPDATE_CHECK: '1', CREWROOM_NO_USAGE: '1',
  };
  const cli = (args) => exec(process.execPath, [cliPath, ...args], {
    cwd: project, env, windowsHide: true, timeout: 14_000,
  });
  t.after(async () => {
    const hub = await runningHub(home);
    await cli(['stop', '--all']).catch(() => {});
    if (hub) await until(() => {
      try {
        process.kill(hub.pid, 0);
        return false;
      } catch (err) {
        if (err.code === 'ESRCH') return true;
        throw err;
      }
    }, 'the test hub process exited');
    await fs.promises.rm(project, { recursive: true, force: true, maxRetries: 5 });
  });

  const before = JSON.parse((await cli(['start', '--json'])).stdout);
  await cli(['join', '--name', 'Background listener']);
  const args = ['wait', '--as', 'Background listener', '--room', before.code];
  await cli([...args, '--timeout', '0']);

  const roomApi = (links, action, body = {}) => fetch(links.invite.replace(/\/join$/, `/api/${action}`), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-key': new URL(links.dashboard).searchParams.get('key') },
    body: JSON.stringify(body),
  });
  const isListening = async (links) => {
    const state = await (await roomApi(links, 'status')).json();
    return state.members.some((member) => member.name === 'Background listener' && member.status === 'listening');
  };
  let exited = false;
  const pending = cli([...args, '--timeout', '10'])
    .then((result) => ({ result }), (error) => ({ error }))
    .finally(() => { exited = true; });
  await until(() => isListening(before), 'the listener entered the room before shutdown');

  await cli(['stop', '--all']);
  await until(async () => !(await runningHub(home)), 'the old hub shut down');
  await delay(200);
  assert.ok(!exited, 'a hub shutdown must not end the background wait');

  const oldPort = Number(new URL(before.invite).port);
  const newPort = oldPort > 65_000 ? oldPort - 32 : oldPort + 1;
  const secondProject = path.join(project, 'another-project');
  fs.mkdirSync(secondProject);
  writeJson(path.join(home, 'rooms.json'), []);
  await cli(['start', '--project', secondProject, '--port', String(newPort), '--json']);
  await delay(1_400);
  assert.ok(!exited, 'allow a brief grace period for the room to reopen on the new hub');

  const after = JSON.parse((await cli(['start', '--json'])).stdout);
  assert.equal(after.code, before.code);
  assert.equal(new URL(after.invite).port, String(oldPort));
  assert.equal((await roomApi(after, 'send', { text: 'hello after restart', to: 'Background listener' })).status, 200);

  const settled = await pending;
  assert.ifError(settled.error);
  assert.match(settled.result.stdout, /hello after restart/);

  const stopped = assert.rejects(cli([...args, '--timeout', '10']), { stderr: /room is stopped.*crewroom start/i });
  await until(() => isListening(after), 'the listener reentered the room before Stop');
  await cli(['stop']);
  await stopped;
});

test('explicit start replaces a same-version hub with an older build stamp', { timeout: 12_000 }, async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'crewroom-stale-hub-'));
  const home = path.join(project, 'test-home');
  const env = { ...process.env, CREWROOM_HOME: home, CREWROOM_NO_UPDATE_CHECK: '1', CREWROOM_NO_USAGE: '1', CREWROOM_PORT: '0' };
  const cli = (args) => exec(process.execPath, [cliPath, ...args], { cwd: project, env, windowsHide: true });
  const oldId = 'stale-hub-fixture';
  let shutdowns = 0;
  const previous = http.createServer((req, res) => {
    if (req.url === '/hub/shutdown') {
      shutdowns++;
      req.resume();
      req.on('end', () => {
        res.setHeader('connection', 'close');
        res.end('{}', () => previous.close());
      });
      return;
    }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health') return res.end(JSON.stringify({ app: 'crewroom', hubId: oldId, version: VERSION, build: 'old' }));
    res.end(JSON.stringify({ code: 'ABCD-EFGH-JKLM' }));
  });
  await new Promise((resolve) => previous.listen(0, '127.0.0.1', resolve));
  writeJson(hubFile(home), { port: previous.address().port, hubId: oldId, key: 'test-hub-key' });
  t.after(async () => {
    if (previous.listening) previous.close();
    await cli(['stop', '--all']).catch(() => {});
    await fs.promises.rm(project, { recursive: true, force: true, maxRetries: 5 });
  });

  await cli(['start', '--json']);
  const current = await runningHub(home);
  assert.equal(shutdowns, 1);
  assert.notEqual(current.hubId, oldId);
  assert.equal(current.version, VERSION);
  assert.match(current.build, /^[0-9a-f]+$/);
});
