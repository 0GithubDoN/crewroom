// Finding (or starting) the local hub, and talking to it.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { askHub } from './lock.js';
import { buildStamp, homeDir, hubFile, readJson, writeJson, CLI_PATH, DEFAULT_PORT, PROJECT_DIR, sameFolder } from './util.js';

const pauseFile = (home) => path.join(home, 'hub.pause.json');

function activePause(home) {
  const pause = readJson(pauseFile(home));
  return pause?.until > Date.now() ? pause : null;
}

export function pauseHub(home, duration = 60_000) {
  const pause = { id: randomUUID(), until: Date.now() + duration };
  writeJson(pauseFile(home), pause, { mode: 0o600 });
  return pause;
}

export function clearPause(home, pause) {
  if (pause && readJson(pauseFile(home))?.id === pause.id) {
    fs.rmSync(pauseFile(home), { force: true });
  }
}

async function health(port, timeout = 1500) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeout) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

/** Info of the running hub, or null. */
export async function runningHub(home = homeDir()) {
  const check = async (timeout) => {
    const info = readJson(hubFile(home));
    if (!info?.port) return null;
    const h = await health(info.port, timeout);
    return h?.app === 'crewroom' && h.hubId === info.hubId ? { ...info, version: h.version, build: h.build } : null;
  };
  const found = await check();
  if (found) return found;
  // hub.json is missing or wrong, or the hub is slow: ask the lock, so that a hub that does run is
  // never overlooked (a second one would split the team). Being asked, it also repairs hub.json.
  const holder = await askHub(home);
  return holder?.port && !holder.stopping ? check(8000) : null;
}

export async function stopHub(info, home) {
  await hubApi(info, 'shutdown', { pause: false });
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    await delay(100);
    if ((await runningHub(home))?.hubId !== info.hubId) return;
  }
  throw new Error('The previous Crewroom hub did not stop.');
}

/** Background callers wait through a pause; an explicit start can resume and replace a stale hub. */
export async function ensureHub({ home = homeDir(), port, quietSpawn = true, resume = false } = {}) {
  let pause;
  let existing;
  for (;;) {
    pause = activePause(home);
    if (pause && !resume) {
      await delay(Math.min(250, Math.max(1, pause.until - Date.now())));
      continue;
    }
    existing = await runningHub(home);
    if (resume || !activePause(home)) break;
  }
  if (!resume) return existing || launchHub(home, port, quietSpawn);

  const expectedBuild = buildStamp();
  if (existing?.build === expectedBuild) {
    clearPause(home, pause);
    return existing;
  }
  pause ||= pauseHub(home);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (existing) await stopHub(existing, home);
    existing = await launchHub(home, port, quietSpawn);
    if (existing.build === expectedBuild) {
      clearPause(home, pause);
      return existing;
    }
  }
  throw new Error('Crewroom could not start the installed build. Try "crewroom start" again.');
}

async function launchHub(home, port, quietSpawn) {
  const logFile = path.join(home, 'hub.log');
  const out = fs.openSync(logFile, 'a');
  const args = [CLI_PATH, 'hub'];
  const wanted = port ?? process.env.CREWROOM_PORT ?? DEFAULT_PORT;
  args.push('--port', String(wanted));
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true,
    env: { ...process.env, CREWROOM_HOME: home },
  });
  child.unref();
  fs.closeSync(out);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    await delay(150);
    const info = await runningHub(home);
    if (info) return info;
    if (child.exitCode !== null && child.exitCode !== 0) break; // it said why in the log
  }
  const tail = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').slice(-12).join('\n') : '';
  if (!quietSpawn) console.error(tail);
  throw new Error(`The Crewroom hub did not start. Log (${logFile}):\n${tail}`);
}

export async function hubApi(info, pathname, body, method = 'POST') {
  const res = await fetch(`http://127.0.0.1:${info.port}/hub/${pathname}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-hub-key': info.key },
    body: method === 'GET' ? undefined : JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/** Get the links for an already running room without reopening a stopped project. */
export async function runningRoomLinks(info, projectRoot) {
  const { rooms } = await hubApi(info, 'rooms', undefined, 'GET');
  const links = rooms.find(({ project }) => sameFolder(projectRoot, project));
  if (!links) throw new Error('The room is stopped. Ask the human to run "crewroom start" in the project folder.');
  return links;
}

/** Find the project folder that has a room (walking up from cwd). */
export function findProjectRoot(start = process.cwd()) {
  let dir = path.resolve(start);
  while (true) {
    if (fs.existsSync(path.join(dir, PROJECT_DIR, 'room.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
