// Every project has its own port, given once and kept for good (~/.crewroom/ports.json). The hub
// holds all of them, also those of stopped rooms: a project's address never changes, no other
// program can take it meanwhile, and an old link says "the room is stopped" instead of nothing.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_DIR, readJson, writeJson, sameFolder as same } from './util.js';

export const FIRST_PROJECT_PORT = 7801;
const RETRY_MS = 2000;
// For tests: outside the ranges from which systems hand out ports to any program that asks.
const anyPort = () => 20_000 + Math.floor(Math.random() * 10_000);

const hasRoom = (project) => fs.existsSync(path.join(project, PROJECT_DIR, 'room.json'));

export class ProjectPorts {
  /** handle(req, res, project); automatic: start looking anywhere (tests, or a hub on port 0). */
  constructor({ home, host, handle, automatic = false, log = () => {}, changed = () => {} }) {
    Object.assign(this, { host, handle, automatic, log, changed });
    this.file = path.join(home, 'ports.json');
    this.held = []; // { project, port, server, listening, blocked, timer, ready }
  }

  _saved() {
    const list = readJson(this.file, []);
    return Array.isArray(list) ? list.filter((x) => typeof x?.project === 'string' && Number.isInteger(x.port)) : [];
  }

  _remember({ project, port, code }) {
    const list = this._saved().filter((x) => x.port !== port && !same(x.project, project));
    writeJson(this.file, [...list, { port, project, code }].sort((a, b) => a.port - b.port));
  }

  _find(project) {
    return this.held.find((x) => same(x.project, project));
  }

  /** At the start: hold the port of every project that still exists. */
  async holdAll() {
    await Promise.all(this._saved().filter((x) => hasRoom(x.project) && !this._find(x.project)).map((x) => this._hold(x.project, x.port)));
  }

  /** Open this project's port, giving it one if it has none. Resolves when it listens, or when it turns out to be taken. */
  async add(project, code) {
    const held = this._find(project);
    if (held) return held.ready;
    const saved = this._saved();
    // A project that was moved keeps its port (a copy, whose original still exists, gets its own).
    const known = saved.find((x) => same(x.project, project)) || saved.find((x) => x.code === code && !hasRoom(x.project));
    if (!known) return this._assign(project, code);
    const moved = same(known.project, project) ? null : this._find(known.project);
    if (moved) this.log(`the project on port ${known.port} moved to ${project}`);
    this._remember({ project, port: known.port, code });
    return this._hold(project, known.port, moved);
  }

  /** Registered at once, so a second call finds it; `before` is the same project at its old place. */
  _hold(project, port, before) {
    const entry = { project, port, server: null, listening: false, blocked: false, timer: null };
    this.held.push(entry);
    entry.ready = before ? this._release(before).then(() => this._take(entry)) : this._take(entry);
    return entry.ready;
  }

  /** The project's own port: never swapped for another one. If a program has it, take it back as soon as it is free. */
  async _take(entry) {
    if (!this.held.includes(entry)) return;
    try {
      const server = await this._listen(entry, entry.port);
      if (!this.held.includes(entry)) return void server.close();
      const late = entry.blocked;
      Object.assign(entry, { server, listening: true, blocked: false });
      if (late) {
        this.log(`port ${entry.port} is free again: ${entry.project} is back on it`);
        this.changed(entry.project);
      }
    } catch (err) {
      if (!this.held.includes(entry)) return;
      if (!entry.blocked) this.log(`port ${entry.port} of ${entry.project} is used by another program (${err.code}); its room is reachable on the main port until that ends`);
      entry.blocked = true;
      entry.timer = setTimeout(() => this._take(entry), RETRY_MS);
      entry.timer.unref?.();
    }
  }

  /** A new project: the first port that is free and was never given to another project. */
  _assign(project, code) {
    const entry = { project, port: null, server: null, listening: false, blocked: false, timer: null };
    this.held.push(entry);
    entry.ready = (async () => {
      for (let port = this.automatic ? anyPort() : FIRST_PROJECT_PORT; port < 65_000; port++) {
        if ([...this._saved(), ...this.held].some((x) => x.port === port)) continue;
        entry.port = port; // reserved while we try it
        try {
          const server = await this._listen(entry, port);
          if (!this.held.includes(entry)) return void server.close();
          Object.assign(entry, { server, listening: true });
          return this._remember({ project, port, code });
        } catch (err) {
          entry.port = null;
          if (!['EADDRINUSE', 'EACCES'].includes(err.code)) {
            this.held = this.held.filter((x) => x !== entry);
            throw err;
          }
        }
      }
    })();
    return entry.ready;
  }

  _listen(entry, port) {
    const server = http.createServer((req, res) => this.handle(req, res, entry.project));
    server.requestTimeout = 0; // long-polling waits
    server.headersTimeout = 60_000;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, this.host, () => {
        server.off('error', reject);
        server.on('error', (err) => this.log(`port ${port}: ${err.message}`));
        resolve(server);
      });
    });
  }

  /** { port, listening } of a project, or null while it has none yet. */
  of(project) {
    const entry = this._find(project);
    return entry?.port ? { port: entry.port, listening: entry.listening } : null;
  }

  async _release(entry) {
    if (!entry) return;
    this.held = this.held.filter((x) => x !== entry);
    clearTimeout(entry.timer);
    if (!entry.server) return;
    await new Promise((resolve) => {
      entry.server.close(() => resolve());
      entry.server.closeAllConnections?.();
    });
  }

  async stop() {
    await Promise.all(this.held.map((entry) => this._release(entry)));
  }
}
