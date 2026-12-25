// Only one hub may run for a Crewroom home folder. Two hubs would open the same rooms, so chats
// would land in different copies of one room and overwrite each other's data.
//
// The lock is a named pipe (Windows) or a Unix socket: the system frees it when the process ends,
// however it ends, so it is never stuck. It also tells anyone who connects where the hub is, which
// works even when hub.json is missing or belongs to a hub that is long gone.

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

/** Names a home folder without revealing it. */
export function homeId(home) {
  const full = path.resolve(home);
  return createHash('sha256').update(['win32', 'darwin'].includes(process.platform) ? full.toLowerCase() : full).digest('hex').slice(0, 16);
}

function lockAddress(home) {
  if (process.platform === 'win32') return `\\\\.\\pipe\\crewroom-${homeId(home)}`;
  const inHome = path.join(path.resolve(home), 'hub.sock');
  return inHome.length < 100 ? inHome : path.join(os.tmpdir(), `crewroom-${homeId(home)}.sock`); // socket paths have a length limit
}

/** What the hub holding the lock says about itself ({port, hubId, stopping}), or null if there is none. */
export function askHub(home, timeout = 2000) {
  return new Promise((resolve) => {
    const socket = net.connect(lockAddress(home));
    let text = '';
    const done = (value) => { clearTimeout(timer); socket.destroy(); resolve(value); };
    const timer = setTimeout(() => done({ busy: true }), timeout);
    socket.setEncoding('utf8');
    socket.on('data', (d) => { text += d; });
    socket.on('end', () => {
      try { done(JSON.parse(text)); } catch { done({ busy: true }); }
    });
    socket.on('error', () => done(null));
  });
}

/**
 * Take the lock, or return null if another hub has it. A hub that is just stopping is waited for.
 * describe() is what askHub() answers.
 */
export async function takeLock(home, describe, { patience = 10_000 } = {}) {
  const address = lockAddress(home);
  const deadline = Date.now() + patience;
  for (;;) {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.end(JSON.stringify(describe()));
    });
    const err = await new Promise((resolve) => {
      server.once('error', resolve);
      server.listen(address, () => resolve(null));
    });
    if (!err) {
      server.on('error', () => {});
      server.unref();
      return { release: () => new Promise((resolve) => { server.close(() => resolve()); }) };
    }
    if (!['EADDRINUSE', 'EACCES'].includes(err.code)) throw err;
    const holder = await askHub(home);
    if (!holder && process.platform !== 'win32') fs.rmSync(address, { force: true }); // left behind by a hub that crashed
    else if (holder?.hubId && !holder.stopping) return null; // no clear answer: it is busy or just ending, so ask again
    if (Date.now() > deadline) return null;
    await delay(100);
  }
}
