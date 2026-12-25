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

function claimGuard(file) {
  try {
    fs.closeSync(fs.openSync(file, 'wx'));
    return true;
  } catch {
    try { if (Date.now() - fs.statSync(file).mtimeMs > 10_000) fs.rmSync(file, { force: true }); } catch {} // its hub crashed too
    return false;
  }
}

/**
 * Take the lock, or return null if another hub has it. A hub that is just stopping is waited for.
 * describe() is what askHub() answers.
 */
export async function takeLock(home, describe, { patience = 10_000 } = {}) {
  const address = lockAddress(home);
  const deadline = Date.now() + patience;
  for (;;) {
    const open = new Set();
    const server = net.createServer((socket) => {
      open.add(socket);
      socket.on('error', () => {}).on('close', () => open.delete(socket));
      socket.end(JSON.stringify(describe()));
    });
    const listen = () => new Promise((resolve) => {
      server.once('error', resolve);
      server.listen(address, () => { server.off('error', resolve); resolve(null); });
    });
    let err = await listen();
    // A socket left behind by a hub that crashed. Only one hub at a time may clear it away and take its place,
    // or it could delete the socket another one has just opened.
    if (err && process.platform !== 'win32' && ['EADDRINUSE', 'EACCES'].includes(err.code) && !(await askHub(home))) {
      const guard = `${address}.clear`;
      if (claimGuard(guard)) {
        try {
          if (!(await askHub(home))) {
            fs.rmSync(address, { force: true });
            err = await listen();
          }
        } finally {
          fs.rmSync(guard, { force: true });
        }
      }
    }
    if (!err) {
      server.on('error', () => {});
      server.unref();
      return { release: () => new Promise((resolve) => { server.close(() => resolve()); for (const s of open) s.destroy(); }) };
    }
    if (!['EADDRINUSE', 'EACCES'].includes(err.code)) throw err;
    const holder = await askHub(home);
    if (holder?.hubId && !holder.stopping) return null; // no clear answer: it is busy or just ending, so ask again
    if (Date.now() > deadline) return null;
    await delay(100);
  }
}
