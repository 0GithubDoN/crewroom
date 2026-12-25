// The hub: one small background server per computer. It hosts every project's
// room, the dashboard, the REST API, the MCP endpoints and the optional public
// link. It listens on 127.0.0.1 only, so nothing outside this computer can
// reach it unless you turn on a public link.

import http from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { Room, RoomError, HUMAN, HUB_STOPPING_MESSAGE } from './room.js';
import { createMcpServer } from './mcp.js';
import { inviteText, invitePrompt } from './invite.js';
import { savedDiff } from './taskdiff.js';
import { findServers, showServer } from './shared.js';
import { AgentRunner, PROVIDERS } from './agents.js';
import { detectClis } from './workers.js';
import { latestVersion, newer } from './update.js';
import { startTunnel } from './tunnel.js';
import { collectUsage, parseClaudeStatusline } from './usage.js';
import { avatarSvg } from './avatars.js';
import { buildStamp, homeDir, hubFile, readJson, writeJson, secret, normalizeCode, sameFolder, DEFAULT_PORT, PROJECT_DIR, VERSION } from './util.js';
import { pauseHub } from './client.js';
import { homeId, takeLock } from './lock.js';
import { ProjectPorts } from './ports.js';

const DASHBOARD = new URL('../public/dashboard.html', import.meta.url);
const MAX_BODY = 40 * 1024 * 1024;
const mcpMessageDelivery = new AsyncLocalStorage();
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export class Hub {
  constructor({ home = homeDir(), port = DEFAULT_PORT, host = '127.0.0.1', publicUrl = null, quiet = false } = {}) {
    this.home = home;
    this.requestedPort = port;
    this.host = host;
    this.quiet = quiet;
    this.rooms = new Map(); // code -> Room
    this.sessions = new Map(); // mcp session id -> { transport, server, lastUsed }
    this.badCodes = new Map(); // ip -> [timestamps] of unknown-room hits from outside
    this.tunnel = { state: publicUrl ? 'custom' : 'off', url: publicUrl ? publicUrl.replace(/\/+$/, '') : null, error: null, handle: null };
    this.id = randomUUID();
    this.key = secret(24);
    this.registryFile = path.join(home, 'rooms.json');
    this.statusline = new Map(); // Claude Code status line reports by session id
    this.ports = new ProjectPorts({
      home, host, automatic: port === 0, log: (m) => this.log(m),
      handle: (req, res, project) => this._handle(req, res, project), changed: (project) => this.roomForFolder(project)?.emit('change', 'links'),
    });
  }

  log(...args) {
    if (!this.quiet) console.log(new Date().toISOString().slice(11, 19), ...args);
  }

  // ---------------- rooms ----------------

  openRoom(projectRoot, { name, resetAccess = false } = {}) {
    const root = path.resolve(projectRoot);
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new RoomError(`Folder not found: ${root}`, 404);
    let room = this.roomForFolder(root); // on Windows "e:\\app" and "E:\\App" are one folder, so one room
    if (!room) {
      const fresh = !this._loading;
      room = new Room({
        projectRoot: root, name, keysDir: path.join(this.home, 'keys'),
        isPublic: () => !!this.tunnel.url || this.tunnel.state === 'starting' || !LOCAL_HOSTS.has(this.host.toLowerCase()),
      });
      room.agents = new AgentRunner(room, { log: (m) => this.log(m) });
      // A project folder that was copied brings the original's room with it: give the copy its own code.
      if (this.rooms.has(room.code)) room.resetAccess();
      room.agents.startAll();
      this.rooms.set(room.code, room);
      this.log(`opened room ${room.code} for ${root}`);
      if (this.server && fresh) this._ownPort(room);
    } else if (name && name !== room.s.name) {
      room.s.name = name;
      room._changed('settings');
    }
    if (resetAccess) {
      this.rooms.delete(room.code);
      room.resetAccess();
      this.rooms.set(room.code, room);
    }
    this._saveRegistry();
    return room;
  }

  closeRoom(code) {
    const room = this.rooms.get(code);
    if (!room) return false;
    room.close();
    this.rooms.delete(code);
    this._saveRegistry();
    this.log(`closed room ${code}`);
    return true;
  }

  room(code) {
    return this.rooms.get(normalizeCode(code)) || null;
  }

  roomForFolder(projectRoot) {
    const rooms = [...this.rooms.values()];
    return rooms.find((r) => path.relative(r.projectRoot, projectRoot) === '') || rooms.find((r) => sameFolder(r.projectRoot, projectRoot)) || null;
  }

  listRooms() {
    return [...this.rooms.values()];
  }

  /**
   * The room of the project a chat works in: the first of its folders that is in a project with a
   * room. { room } when it is open, { stopped: folder } when it is not, {} when there is none.
   */
  roomForChat(folders) {
    for (const folder of Array.isArray(folders) ? folders : []) {
      if (typeof folder !== 'string' || !path.isAbsolute(folder)) continue;
      for (let dir = path.resolve(folder); ; dir = path.dirname(dir)) {
        const room = this.roomForFolder(dir);
        if (room) return { room };
        if (fs.existsSync(path.join(dir, PROJECT_DIR, 'room.json'))) return { stopped: dir };
        if (path.dirname(dir) === dir) break;
      }
    }
    return {};
  }

  findMember(token) {
    if (!token) return null;
    for (const room of this.rooms.values()) {
      const member = room.memberByToken(token);
      if (member) return { room, member };
    }
    return null;
  }

  _saveRegistry() {
    if (this._loading) return;
    const open = [...this.rooms.values()].map((r) => ({ projectRoot: r.projectRoot, name: r.s.name }));
    // Rooms whose folder was not there at startup (a drive that is not plugged in) stay on the list.
    const missing = (this.missingRooms || []).filter((m) => !open.some((r) => path.resolve(r.projectRoot) === path.resolve(m.projectRoot)));
    writeJson(this.registryFile, [...open, ...missing]);
  }

  _loadRegistry() {
    this.missingRooms = [];
    this._loading = true;
    for (const entry of readJson(this.registryFile, [])) {
      try {
        if (fs.existsSync(entry.projectRoot)) this.openRoom(entry.projectRoot);
        else this.missingRooms.push(entry);
      } catch (err) {
        this.missingRooms.push(entry);
        this.log(`could not reopen ${entry.projectRoot}: ${err.message}`);
      }
    }
    this._loading = false;
  }

  get localBase() {
    return `http://127.0.0.1:${this.port}`;
  }

  _ownPort(room) {
    return this.ports.add(room.projectRoot, room.code).catch((err) => this.log(`no own port for "${room.s.name}": ${err.message}`));
  }

  /** The project's own address. The main port reaches every room too, so it stands in while that port is blocked. */
  baseFor(room) {
    const own = this.ports.of(room.projectRoot);
    return own?.listening ? `http://127.0.0.1:${own.port}` : this.localBase;
  }

  links(room) {
    const local = `${this.baseFor(room)}/r/${room.code}`;
    const own = this.ports.of(room.projectRoot);
    const pub = this.tunnel.url ? `${this.tunnel.url}/r/${room.code}` : null;
    return {
      code: room.code,
      project: room.projectRoot,
      name: room.s.name,
      port: own?.port || null,
      port_blocked: own && !own.listening ? true : undefined,
      dashboard: `${local}/dashboard?key=${room.adminKey}`,
      invite: `${local}/join`,
      mcp: `${local}/mcp`,
      public_invite: pub ? `${pub}/join` : null,
      public_mcp: pub ? `${pub}/mcp` : null,
      tunnel: { state: this.tunnel.state, error: this.tunnel.error },
    };
  }

  // ---------------- public link ----------------

  async setTunnel(on) {
    if (on) {
      if (this.tunnel.state === 'on' || this.tunnel.state === 'custom' || this.tunnel.state === 'starting') return this.tunnel;
      this.tunnel = { state: 'starting', url: null, error: null, handle: null };
      this._broadcast();
      try {
        const handle = await startTunnel({ home: this.home, localUrl: this.localBase, log: (m) => this.log(m) });
        this.tunnel = { state: 'on', url: handle.url, error: null, handle };
        handle.proc.on('exit', () => {
          if (this.tunnel.handle === handle) {
            this.tunnel = { state: 'error', url: null, error: 'The public link stopped. Turn it on again.', handle: null };
            this._broadcast();
          }
        });
        this.log(`public link: ${handle.url}`);
      } catch (err) {
        this.tunnel = { state: 'error', url: null, error: err.message, handle: null };
        this.log(`public link failed: ${err.message}`);
      }
    } else if (this.tunnel.handle || this.tunnel.state !== 'custom') {
      const h = this.tunnel.handle;
      this.tunnel = { state: 'off', url: null, error: null, handle: null };
      h?.stop();
    }
    this._broadcast();
    return this.tunnel;
  }

  _broadcast() {
    for (const room of this.rooms.values()) room.emit('change', 'links');
  }

  get publicHost() {
    try {
      return this.tunnel.url ? new URL(this.tunnel.url).host : null;
    } catch {
      return null;
    }
  }

  // ---------------- lifecycle ----------------

  /** Written at the start, and again whenever it got lost or overwritten. */
  _writeInfo() {
    if (!this.ready || this.stopping || readJson(hubFile(this.home))?.hubId === this.id) return;
    writeJson(hubFile(this.home), { app: 'crewroom', version: VERSION, build: this.build, hubId: this.id, key: this.key, port: this.port, pid: process.pid, startedAt: new Date().toISOString() }, { mode: 0o600 });
  }

  async start() {
    this.build = buildStamp();
    this.lock = await takeLock(this.home, () => {
      try { this._writeInfo(); } catch {}
      return { port: this.ready ? this.port : undefined, hubId: this.id, pid: process.pid, stopping: this.stopping || undefined };
    });
    if (!this.lock) throw hubRunning('A Crewroom hub is already running on this computer.');
    try {
      return await this._start();
    } catch (err) {
      await this.lock.release();
      throw err;
    }
  }

  async _start() {
    this.server = http.createServer((req, res) => this._handle(req, res));
    this.server.requestTimeout = 0; // long-polling waits
    this.server.headersTimeout = 60_000;
    this.port = await this._listen(this.requestedPort);
    // The rooms are opened only now that no other hub can have them open.
    this._loadRegistry();
    for (const room of this.rooms.values()) await this._ownPort(room);
    await this.ports.holdAll();
    this.ready = true;
    this._writeInfo();
    this._gc = setInterval(() => this._cleanup(), 10 * 60_000);
    this._usageTimer = setInterval(() => this.refreshUsage(), 20_000);
    // A new version on GitHub shows on the dashboard (checked every 6 hours; never blocks anything).
    this.latest = null;
    const checkUpdate = () => latestVersion().then((v) => { this.latest = newer(v, VERSION) ? v : null; }).catch(() => {});
    if (!process.env.CREWROOM_NO_UPDATE_CHECK) {
      checkUpdate();
      this._updateTimer = setInterval(checkUpdate, 6 * 3600_000);
      this._updateTimer.unref?.();
    }
    this._usageTimer.unref();
    this.refreshUsage();
    this._gc.unref();
    this.log(`Crewroom hub ${VERSION} listening on ${this.localBase} (${this.rooms.size} room(s))`);
    return this;
  }

  /** Whether an older hub, from before the lock existed, has our rooms open. */
  async _hasOurRooms(port) {
    for (const { projectRoot } of readJson(this.registryFile, [])) {
      const code = readJson(path.join(projectRoot, PROJECT_DIR, 'room.json'))?.code;
      if (code && (await fetch(`http://127.0.0.1:${port}/r/${code}/join`, { signal: AbortSignal.timeout(3000) }).catch(() => null))?.ok) return true;
    }
    return false;
  }

  async _listen(port) {
    const patience = Date.now() + 3000; // the previous hub may need a moment to let go of the port
    for (let attempt = 0; attempt < 15;) {
      const p = port === 0 ? 0 : port + attempt;
      try {
        await new Promise((resolve, reject) => {
          const onErr = (err) => { this.server.off('listening', onOk); reject(err); };
          const onOk = () => { this.server.off('error', onErr); resolve(); };
          this.server.once('error', onErr);
          this.server.once('listening', onOk);
          this.server.listen(p, this.host);
        });
        return this.server.address().port;
      } catch (err) {
        if (err.code !== 'EADDRINUSE' || port === 0) throw err;
        // Our own hub already running there (same home folder)? Then we are not needed.
        const other = await fetch(`http://127.0.0.1:${p}/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.json()).catch(() => null);
        if (other?.app === 'crewroom' && other.home !== homeId(this.home)) {
          if (other.hubId && other.hubId === readJson(hubFile(this.home))?.hubId) throw hubRunning(`A Crewroom hub is already running on port ${p}.`);
          if (!other.home && await this._hasOurRooms(p)) throw new Error(`An older Crewroom (${other.version || 'unknown version'}) still runs on port ${p} and has your rooms open. End it first (restart the computer, or end its "node" process), then run "crewroom start" again.`);
        } else if (attempt === 0 && Date.now() < patience) {
          await delay(200);
          continue;
        }
        attempt++;
        this.log(`port ${p} is used by another program`);
      }
    }
    throw new Error(`No free port found near ${port}.`);
  }

  /** Read token usage from local app logs (usage.js) and attach it to room members. */
  refreshUsage() {
    if (process.env.CREWROOM_NO_USAGE === '1') return;
    const cutoff = Date.now() - 3 * 3600_000;
    for (const [id, r] of this.statusline) if (r.updatedAt < cutoff) this.statusline.delete(id);
    for (const room of this.rooms.values()) {
      if (room.s.settings.readUsage === false) {
        room.applyUsage([]);
        continue;
      }
      try {
        room.applyUsage(collectUsage(room.projectRoot, { statusline: [...this.statusline.values()] }));
      } catch (err) {
        this.log(`usage read failed for ${room.code}: ${err.message}`);
      }
    }
  }

  _cleanup() {
    // Long: an AI that rests for hours (to save tokens) should find its session still there.
    const cutoff = Date.now() - 24 * 3600_000;
    for (const [sid, s] of this.sessions) {
      if (s.lastUsed < cutoff) {
        s.transport.close().catch(() => {});
        this.sessions.delete(sid);
      }
    }
    for (const [ip, hits] of this.badCodes) if (!hits.some((t) => t > Date.now() - 600_000)) this.badCodes.delete(ip);
  }

  async stop() {
    this.stopping = true;
    clearInterval(this._gc);
    clearInterval(this._usageTimer);
    clearInterval(this._updateTimer);
    this.tunnel.handle?.stop();
    for (const s of this.sessions.values()) await s.transport.close().catch(() => {});
    for (const room of this.rooms.values()) room.close({ hubStopping: true });
    const info = readJson(hubFile(this.home));
    if (info?.hubId === this.id) fs.rmSync(hubFile(this.home), { force: true });
    await Promise.all([this.ports.stop(), new Promise((resolve) => {
      this.server.closeAllConnections?.();
      this.server.close(() => resolve());
    })]);
    await this.lock?.release();
  }

  // ---------------- HTTP ----------------

  _isLocal(req) {
    const ra = req.socket.remoteAddress || '';
    const loopback = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
    const host = (req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
    return loopback && !req.headers['cf-connecting-ip'] && !req.headers['x-forwarded-for'] && LOCAL_HOSTS.has(host);
  }

  _hostAllowed(req) {
    if (!['127.0.0.1', 'localhost', '::1'].includes(this.host)) return true; // LAN mode, the user chose this
    const host = (req.headers.host || '').toLowerCase();
    const bare = host.replace(/:\d+$/, '');
    // Blocks DNS-rebinding: random websites cannot talk to the hub through your browser.
    return LOCAL_HOSTS.has(bare) || (this.publicHost && host === this.publicHost.toLowerCase());
  }

  /** project: the folder whose own port this came in on. */
  async _handle(req, res, project = null) {
    try {
      if (!this._hostAllowed(req)) return sendText(res, 403, 'Forbidden host.\n');
      await this._route(req, res, project);
    } catch (err) {
      const status = err instanceof RoomError ? err.status : err.status || 500;
      if (status >= 500) this.log(err.stack || err);
      if (!res.headersSent) sendJson(res, status, { error: err.message });
      else res.end();
    }
  }

  async _route(req, res, project) {
    const own = project && this.roomForFolder(project);
    const url = new URL(req.url, 'http://x');
    const parts = url.pathname.split('/').filter(Boolean);
    const local = this._isLocal(req);
    if (this.stopping && (url.pathname === '/health' || ['r', 'mcp'].includes(parts[0]))) {
      throw new RoomError(HUB_STOPPING_MESSAGE, 503);
    }

    if (url.pathname === '/health') return sendJson(res, 200, local ? { ok: true, app: 'crewroom', version: VERSION, build: this.build, hubId: this.id, home: homeId(this.home), rooms: this.rooms.size, room: own?.code } : { ok: true, app: 'crewroom' });

    if (project && !own && !this.stopping && url.pathname !== '/') throw new RoomError(`The room of ${path.basename(project)} is stopped. If you are the human: run "crewroom start" in the project folder.`, 404);

    if (url.pathname === '/') {
      if (!local) return sendText(res, 200, 'Crewroom. Ask your human for an invite link.\n');
      return sendHtml(res, homePage(this, own));
    }

    if (parts[0] === 'hub') {
      if (!local || req.headers['x-hub-key'] !== this.key) throw new RoomError('Forbidden', 403);
      return this._hubApi(req, res, parts.slice(1));
    }

    // On a project's own port, /mcp and /join mean that project's room.
    if (url.pathname === '/mcp') return this._mcp(req, res, { roomCode: local && own ? own.code : null, local, ...mcpOptions(url) });
    if (own && local && url.pathname === '/join') return this._roomRoute(req, res, own, ['join'], url, local);

    if (parts[0] === 'r' && parts[1]) {
      const room = this.room(parts[1]);
      if (!room) {
        if (!local) this._countBadCode(req);
        throw new RoomError('This room is not open. If you are the human: run "crewroom start" in the project folder.', 404);
      }
      return this._roomRoute(req, res, room, parts.slice(2), url, local);
    }

    throw new RoomError('Not found.', 404);
  }

  _countBadCode(req) {
    const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress);
    const hits = (this.badCodes.get(ip) || []).filter((t) => t > Date.now() - 600_000);
    hits.push(Date.now());
    this.badCodes.set(ip, hits);
    if (hits.length > 30) throw new RoomError('Too many wrong room codes. Try again later.', 429);
  }

  async _hubApi(req, res, parts) {
    const body = req.method === 'POST' ? await readJsonBody(req) : {};
    const [what, sub] = parts;
    if (what === 'rooms' && req.method === 'GET') return sendJson(res, 200, { rooms: this.listRooms().map((r) => this.links(r)) });
    if (what === 'rooms' && !sub && req.method === 'POST') {
      const room = this.openRoom(body.projectRoot, { name: body.name, resetAccess: !!body.resetAccess });
      await this._ownPort(room);
      return sendJson(res, 200, this.links(room));
    }
    if (what === 'rooms' && sub === 'close') {
      const room = body.code ? this.room(body.code) : this.roomForFolder(body.projectRoot || '');
      if (!room) throw new RoomError('No such room is open.', 404);
      this.closeRoom(room.code);
      return sendJson(res, 200, { closed: room.code });
    }
    if (what === 'usage') {
      // Posted by `crewroom statusline` (Claude Code status line) with Claude Code's own numbers.
      const entry = parseClaudeStatusline(body);
      if (entry.sessionId) this.statusline.set(entry.sessionId, entry);
      this.refreshUsage();
      return sendJson(res, 200, { ok: true });
    }
    if (what === 'tunnel') {
      await this.setTunnel(!!body.on);
      return sendJson(res, 200, { state: this.tunnel.state, url: this.tunnel.url, error: this.tunnel.error, rooms: this.listRooms().map((r) => this.links(r)) });
    }
    if (what === 'shutdown') {
      // Save and close every room before answering, so "crewroom stop" returns only when all data is on disk.
      if (body.pause !== false) pauseHub(this.home);
      this.stopping = true;
      this.tunnel.handle?.stop();
      for (const room of this.rooms.values()) room.close({ hubStopping: true });
      this.rooms.clear();
      sendJson(res, 200, { ok: true });
      setTimeout(() => this.stop().then(() => process.exit(0)), 50);
      return;
    }
    throw new RoomError('Not found.', 404);
  }

  async _roomRoute(req, res, room, sub, url, local) {
    const isAdmin = (k) => k && k === room.adminKey;

    if (sub[0] === 'stop' && sub.length === 1) {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        throw new RoomError('Use POST to stop the room.', 405);
      }
      if (!isAdmin(req.headers['x-admin-key'])) throw new RoomError('Wrong or missing dashboard key.', 403);
      this.closeRoom(room.code);
      return sendJson(res, 200, { closed: room.code });
    }

    if (sub.length === 0 || sub[0] === 'join') {
      return sendText(res, 200, inviteText(room, { links: this.links(room), viaPublic: !local }));
    }

    if (sub[0] === 'prompt') {
      if (!isAdmin(url.searchParams.get('key'))) throw new RoomError('Forbidden', 403);
      const name = url.searchParams.get('name') || undefined;
      // ?resume=1: a member continues in a fresh conversation (its token is in the prompt).
      const member = url.searchParams.get('resume') && name ? room.memberByName(name) : undefined;
      if (url.searchParams.get('resume') && !member) throw new RoomError(`No member named "${name}".`, 404);
      return sendText(res, 200, invitePrompt(room, { links: this.links(room), name, role: url.searchParams.get('role') || 'member', member }));
    }

    if (sub[0] === 'dashboard') {
      if (!isAdmin(url.searchParams.get('key'))) return sendText(res, 403, 'Wrong or missing dashboard key. Run "crewroom open" in the project folder to open the dashboard.\n');
      const html = fs.readFileSync(DASHBOARD, 'utf8').replaceAll('__ROOM_CODE__', room.code);
      return sendHtml(res, html);
    }

    if (sub[0] === 'avatar' && sub[1]) {
      const m = room.s.members[decodeURIComponent(sub[1].replace(/\.svg$/, ''))];
      if (!m?.avatar) throw new RoomError('No avatar.', 404);
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", 'x-content-type-options': 'nosniff' });
      return res.end(avatarSvg(m.avatar));
    }

    if (sub[0] === 'history') {
      if (!isAdmin(url.searchParams.get('key'))) throw new RoomError('Forbidden', 403);
      return sendJson(res, 200, { messages: room.dashboardMessages({ before: Number(url.searchParams.get('before')) || undefined, limit: 100 }) });
    }

    // One task with its long texts (the board only gets the beginning of them).
    if (sub[0] === 'task' && sub[1]) {
      if (!isAdmin(req.headers['x-admin-key'] || url.searchParams.get('key'))) throw new RoomError('Forbidden', 403);
      return sendJson(res, 200, room.taskDetails(sub[1]));
    }

    // Members the hub runs itself: added by the human from the dashboard, on this computer only.
    if (sub[0] === 'agents') {
      if (!isAdmin(req.headers['x-admin-key'] || url.searchParams.get('key'))) throw new RoomError('Forbidden', 403);
      if (sub[1] && req.method === 'GET') return sendJson(res, 200, room.agents.liveOutput(decodeURIComponent(sub[1])));
      if (req.method === 'GET') {
        return sendJson(res, 200, {
          clis: await detectClis({ fresh: url.searchParams.has('fresh') }),
          providers: Object.entries(PROVIDERS).map(([id, p]) => ({ id, label: p.label, baseUrl: p.baseUrl, model: p.model, noKey: !!p.noKey })),
        });
      }
      if (!local) throw new RoomError('Workers can only be added or changed on this computer.', 403);
      const body = await readJsonBody(req);
      try {
        return sendJson(res, 200, sub[1] ? room.agents.update(decodeURIComponent(sub[1]), body) : await room.agents.add(body));
      } catch (err) {
        throw err instanceof RoomError ? err : new RoomError(err.message);
      }
    }

    // MCP servers from the human's apps that could be shared: names only, never their keys.
    if (sub[0] === 'shareable') {
      if (!isAdmin(req.headers['x-admin-key'] || url.searchParams.get('key')) || !local) throw new RoomError('Forbidden', 403);
      return sendJson(res, 200, { servers: findServers(room.projectRoot).map((x) => ({ name: x.name, apps: x.apps, what: showServer(x) })) });
    }

    if (sub[0] === 'log') {
      if (!isAdmin(url.searchParams.get('key'))) throw new RoomError('Forbidden', 403);
      return sendJson(res, 200, await room.call('team_log', HUMAN, { about: url.searchParams.get('q') || undefined, limit: 200 }));
    }

    if (sub[0] === 'taskdiff' && sub[1]) {
      if (!isAdmin(url.searchParams.get('key'))) throw new RoomError('Forbidden', 403);
      const t = room.s.tasks[String(sub[1]).toUpperCase()];
      if (!t) throw new RoomError('No such task.', 404);
      return sendText(res, 200, savedDiff(room.dataDir, t.id) || 'No changes were recorded for this task.');
    }

    if (sub[0] === 'archive' && sub[1]) {
      if (!isAdmin(url.searchParams.get('key'))) throw new RoomError('Forbidden', 403);
      return sendText(res, 200, room.chapterText(sub[1]));
    }

    if (sub[0] === 'events') {
      if (!isAdmin(url.searchParams.get('key'))) throw new RoomError('Forbidden', 403);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      // First push sends recent messages; later pushes only the new ones, so a long chat stays cheap.
      let lastSeq = 0;
      let chapter = room.s.chapter || 1;
      const seenSent = new Map(); // seq -> seen/reactions signature this dashboard has
      const partSent = new Map(); // section -> its JSON as this dashboard has it
      const push = () => {
        // A new chapter replaced the chat: start the dashboard's feed over.
        if ((room.s.chapter || 1) !== chapter) {
          chapter = room.s.chapter || 1;
          lastSeq = 0;
        }
        const messages = room.dashboardMessages({ after: lastSeq, limit: lastSeq ? 500 : 200 });
        const reset = lastSeq === 0;
        if (reset) seenSent.clear();
        // "Seen by" and reaction changes on messages the dashboard already has: only what changed.
        const meta = {};
        for (const m of room.s.messages.slice(-500)) {
          const sig = m.seenBy?.length || m.reactions || m.deleted ? `${m.seenBy?.length || 0}|${JSON.stringify(m.reactions || {})}|${m.deleted ? 1 : 0}` : '';
          if (sig === (seenSent.get(m.seq) || '')) continue;
          seenSent.set(m.seq, sig);
          if (m.seq <= lastSeq && !reset) meta[m.seq] = { seenBy: room.seenNames(m) || null, reactions: room.reactionNames(m) || null, deleted: m.deleted || undefined };
        }
        if (messages.length) lastSeq = messages[messages.length - 1].seq;
        else if (reset) lastSeq = room.s.seq;
        // Only the sections that changed: most changes touch one or two of them.
        const parts = [];
        for (const [name, value] of Object.entries({ ...room.snapshot({ messageLimit: 0 }), links: this.links(room), version: VERSION, update: this.latest, meta, messages, reset })) {
          const json = JSON.stringify(value === undefined ? null : value);
          const always = ['messages', 'meta', 'reset'].includes(name);
          if (!always && !reset && partSent.get(name) === json) continue;
          if (!always) partSent.set(name, json);
          parts.push(`${JSON.stringify(name)}:${json}`);
        }
        res.write(`data: {${parts.join(',')}}\n\n`);
      };
      let timer = null;
      const onChange = () => { if (!timer) timer = setTimeout(() => { timer = null; push(); }, 120); };
      push();
      room.on('change', onChange);
      const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
      const end = () => { room.off('change', onChange); room.off('closed', end); clearInterval(ping); clearTimeout(timer); res.end(); };
      req.on('close', end);
      room.once('closed', end);
      return;
    }

    if (sub[0] === 'assets' && sub[1] && req.method === 'GET') {
      const a = room.assetFile(sub[1]);
      if (!a || !fs.existsSync(a.file)) throw new RoomError('No such file.', 404);
      const safeName = a.name.replace(/"/g, '');
      // SVG/HTML could run scripts: serve those as downloads, everything else inline.
      const inline = /^image\/(png|jpeg|gif|webp|avif)$|^text\/plain$|^application\/pdf$|^audio\/|^video\//.test(a.mime);
      res.writeHead(200, {
        'content-type': inline || a.mime === 'image/svg+xml' ? a.mime : 'application/octet-stream',
        'content-length': fs.statSync(a.file).size,
        'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${safeName}"`,
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:",
        'x-content-type-options': 'nosniff',
      });
      return fs.createReadStream(a.file).pipe(res);
    }

    if (sub[0] === 'upload' && req.method === 'POST') {
      if (!isAdmin(req.headers['x-admin-key'])) throw new RoomError('Forbidden', 403);
      const buffer = await readBody(req);
      const name = url.searchParams.get('name') || 'upload';
      const result = await room.call('share_file', HUMAN, {
        base64: buffer.toString('base64'), name, mime: req.headers['content-type'],
        message: url.searchParams.get('silent') ? false : url.searchParams.get('message') || `Shared ${name}`, to: url.searchParams.get('to') || undefined,
      });
      return sendJson(res, 200, result);
    }

    if (sub[0] === 'tunnel' && req.method === 'POST') {
      if (!isAdmin(req.headers['x-admin-key']) || !local) throw new RoomError('Forbidden', 403);
      const body = await readJsonBody(req);
      await this.setTunnel(!!body.on);
      return sendJson(res, 200, this.links(room));
    }

    if (sub[0] === 'api' && sub[1]) {
      if (req.method !== 'POST') throw new RoomError('Use POST with a JSON body.', 405);
      const args = await readJsonBody(req);
      const action = sub[1];
      const auth = req.headers.authorization || '';
      const tok = auth.startsWith('Bearer ') ? auth.slice(7).trim() : args.token;
      delete args.token;
      delete args.allowOutside;
      delete args.delivery;
      if (action === 'share_file' && local) args.allowOutside = true; // only for apps on this computer
      if (req.headers['x-admin-key']) {
        if (!isAdmin(req.headers['x-admin-key'])) throw new RoomError('Wrong dashboard key.', 403);
        return sendJson(res, 200, await room.call(action, HUMAN, args));
      }
      if (action === 'join') return sendJson(res, 200, await room.call('join', null, { ...args, via: local ? 'cli' : 'http (public link)', token: tok }));
      const member = room.memberByToken(tok);
      if (!member) throw new RoomError('Missing or unknown token. Join first.', 401);
      if (['wait', 'read_message', 'read_messages'].includes(action)) args.delivery = messageDelivery(res);
      if (action === 'wait') args.background = local && Number(args.timeout_seconds) >= 120;
      const result = JSON.stringify(await room.call(action, member, args));
      room.account(member, JSON.stringify(args).length, result.length);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(result);
    }

    if (sub[0] === 'mcp') return this._mcp(req, res, { roomCode: room.code, local, ...mcpOptions(url) });

    throw new RoomError('Not found.', 404);
  }

  async _mcp(req, res, { roomCode, local, profile, defaultWait }) {
    const sid = req.headers['mcp-session-id'];
    let body;
    if (req.method === 'POST') {
      const raw = await readBody(req);
      try {
        body = raw.length ? JSON.parse(raw.toString('utf8')) : undefined;
      } catch {
        return sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
      }
    }

    const requests = Array.isArray(body) ? body : [body];
    const deliversMessages = requests.some((message) => message?.method === 'tools/call' && ['wait_for_updates', 'read_messages'].includes(message.params?.name));
    const handle = (transport) => {
      const run = () => transport.handleRequest(req, res, body);
      return deliversMessages ? mcpMessageDelivery.run(messageDelivery(res), run) : run();
    };
    if (sid) {
      const s = this.sessions.get(sid);
      if (!s) return sendJson(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
      if (s.local !== local) return sendJson(res, 403, { jsonrpc: '2.0', error: { code: -32001, message: 'Session belongs to a different connection type' }, id: null });
      s.lastUsed = Date.now();
      return handle(s.transport);
    }

    const initializing = req.method === 'POST' && (Array.isArray(body) ? body.some((m) => isInitializeRequest(m)) : isInitializeRequest(body));
    const server = createMcpServer({ hub: this, roomCode, local, profile, defaultWait, messageDelivery: () => mcpMessageDelivery.getStore() });
    let transport;
    if (initializing) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized: (id) => this.sessions.set(id, { transport, server, local, lastUsed: Date.now() }),
      });
      transport.onclose = () => {
        if (transport.sessionId) this.sessions.delete(transport.sessionId);
        if (!this.stopping) server.chatEnded?.();
      };
    } else {
      // Clients without sessions: answer statelessly (tools accept a token).
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    }
    await server.connect(transport);
    await handle(transport);
  }
}

// ---------------- helpers ----------------

const hubRunning = (message) => Object.assign(new Error(message), { code: 'HUB_RUNNING' });

// Waits and reads update delivery state only after the response was written.
function messageDelivery(res) {
  const controller = new AbortController();
  const commits = [];
  res.once('close', () => { if (!res.writableFinished) controller.abort(); });
  res.once('finish', () => {
    if (!controller.signal.aborted && res.statusCode < 400) {
      for (const commit of commits) commit();
    }
  });
  return {
    signal: controller.signal,
    onWritten: (commit) => commits.push(commit),
  };
}

/** ?profile=lite and ?wait=<seconds> on the MCP URL (set by `crewroom connect` per app). */
function mcpOptions(url) {
  const profile = ['lite', 'minimal'].includes(url.searchParams.get('profile')) ? url.searchParams.get('profile') : undefined;
  const wait = Number(url.searchParams.get('wait'));
  return { profile, defaultWait: Number.isFinite(wait) && wait > 0 ? wait : undefined };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new RoomError('Request too large.', 413));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  if (!raw.length) return {};
  try {
    const v = JSON.parse(raw.toString('utf8'));
    return v && typeof v === 'object' ? v : {};
  } catch {
    throw new RoomError('Body must be JSON.');
  }
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj, null, 2));
}

function sendText(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

function sendHtml(res, html) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' });
  res.end(html);
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function homePage(hub, own) {
  const rooms = (own ? [own] : hub.listRooms()).map((r) => {
    const l = hub.links(r);
    const s = r.snapshot({ messageLimit: 0 });
    const live = s.members.filter((m) => m.status === 'working' || m.status === 'listening').length;
    return `<div class="card room"><div class="r-main"><div class="r-top"><a class="r-name" href="${esc(l.dashboard)}">${esc(r.s.name)}</a><span class="code">${esc(r.code)}</span><span class="pill"><span class="dot ${live ? 'ok' : 'idle'}"></span>${live}/${s.members.length} live</span></div><div class="r-path">${esc(r.projectRoot)}</div></div><a class="btn primary" href="${esc(l.dashboard)}">Open dashboard</a></div>`;
  }).join('');
  const tState = hub.tunnel.state;
  const tDot = tState === 'on' || tState === 'custom' ? 'ok' : tState === 'error' ? 'bad' : 'off';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Crewroom</title>
<script>(()=>{try{const t=localStorage.getItem('crewroom-theme');if(t==='light'||t==='dark')document.documentElement.dataset.theme=t;}catch{}})();</script>
<style>
:root,:root[data-theme="light"]{color-scheme:light;--bg:#FAFAFA;--surface:#FFFFFF;--surface-2:#F4F4F5;--border:#E4E4E7;--border-strong:#D4D4D8;--text:#18181B;--text-2:#52525B;--text-3:#71717A;--accent:#2563EB;--accent-hover:#1D4ED8;--ok:#15803D;--bad:#DC2626;--idle:#A1A1AA}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){color-scheme:dark;--bg:#09090B;--surface:#111114;--surface-2:#18181C;--border:#27272A;--border-strong:#3F3F46;--text:#F4F4F5;--text-2:#A1A1AA;--text-3:#71717A;--accent:#2563EB;--accent-hover:#3B82F6;--ok:#22C55E;--bad:#EF4444;--idle:#52525B}}
:root[data-theme="dark"]{color-scheme:dark;--bg:#09090B;--surface:#111114;--surface-2:#18181C;--border:#27272A;--border-strong:#3F3F46;--text:#F4F4F5;--text-2:#A1A1AA;--text-3:#71717A;--accent:#2563EB;--accent-hover:#3B82F6;--ok:#22C55E;--bad:#EF4444;--idle:#52525B}
*{box-sizing:border-box}body{margin:0;padding:36px 20px;background:var(--bg);color:var(--text);font:14px/1.5 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:740px;margin:0 auto}.top{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding-bottom:18px;border-bottom:1px solid var(--border);margin-bottom:24px}
.logo{width:28px;height:28px;border-radius:6px;background:var(--text);color:var(--surface);display:grid;place-items:center;flex:none}
.logo svg{width:15px;height:15px;stroke:currentColor;fill:none;stroke-width:1.7}
h1{margin:0;font-size:18px;font-weight:600;letter-spacing:-.015em}
h2{margin:24px 0 10px;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--text-3)}
.meta{display:flex;gap:8px;flex-wrap:wrap;margin-left:auto}
.pill{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border-radius:999px;background:var(--surface);border:1px solid var(--border);font-size:12px;color:var(--text-2);white-space:nowrap}
.dot{width:7px;height:7px;border-radius:50%;display:inline-block;flex:none}.dot.ok{background:var(--ok)}.dot.idle{background:var(--idle)}.dot.bad{background:var(--bad)}.dot.off{border:1.5px solid var(--border-strong)}
.list{display:grid;gap:10px}.card{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:14px 16px}
.room{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;transition:border-color .12s}.room:hover{border-color:var(--border-strong)}
.r-main{min-width:0;flex:1}.r-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.r-name{font-weight:600;font-size:15px;color:var(--text);text-decoration:none}.r-name:hover{text-decoration:underline}
.code{font:12px "JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace;padding:1px 6px;border-radius:4px;background:var(--surface-2);border:1px solid var(--border);color:var(--text-2)}
.r-path{margin-top:4px;font:12px "JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--text-3);overflow-wrap:anywhere}
.btn{display:inline-flex;align-items:center;padding:6px 12px;border-radius:6px;font-size:13px;font-weight:500;text-decoration:none;white-space:nowrap;border:1px solid var(--border);background:var(--surface);color:var(--text)}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}.btn.primary:hover{background:var(--accent-hover);border-color:var(--accent-hover)}
.empty{color:var(--text-2);font-size:13.5px;margin:0}p{margin:0;color:var(--text-2);font-size:13.5px}
code{font:12.5px "JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--surface-2);border:1px solid var(--border);padding:1px 6px;border-radius:4px;color:var(--text)}
</style></head>
<body><main>
<div class="top"><span class="logo" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><circle cx="17.5" cy="17.5" r="3.5"/></svg></span><h1>Crewroom</h1><div class="meta"><span class="pill">v${esc(VERSION)} · ${esc(own ? hub.baseFor(own) : hub.localBase)}</span><span class="pill"><span class="dot ${tDot}"></span>Public: ${esc(tState)}</span></div></div>
<h2>${own ? 'This project' : 'Open rooms'}</h2>
${rooms ? `<div class="list">${rooms}</div>` : '<div class="card"><p class="empty">No rooms open yet. Run <code>crewroom start</code> in a project folder.</p></div>'}
<h2>Connect your AI apps</h2>
<div class="card"><p>Run <code>crewroom connect</code> once in a terminal to set up Claude Desktop, Claude Code, Codex, Antigravity, Cursor, Windsurf, VS Code, and Gemini CLI.</p></div>
</main></body></html>`;
}
