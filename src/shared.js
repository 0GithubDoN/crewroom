// MCP servers shared with the whole room. The human picks one of the servers already set up in
// their AI apps (or an AI suggests one and the human approves it); the hub runs it once, and every
// member can use its tools through the toolbox, whatever app it lives in.
//
// The tool lists stay here and are looked up when needed, so a shared server with 100 tools adds
// nothing to what the apps resend with every request. Commands, keys and headers are kept in the
// human's own folder, never in the project.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { APPS } from './connect.js';
import { readJson, writeJson, sameFolder, VERSION } from './util.js';

const START_MS = 90_000; // the first npx run downloads the package
const CALL_MS = 30 * 60_000;
const IDLE_MS = 15 * 60_000;
const MAX_RESULT = 20_000;
const MAX_LISTED = 40;

export const serverName = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 31);

// ---------------- what the human's apps have ----------------

/** The [mcp_servers.*] tables of Codex's config.toml: strings, string arrays and tables of strings. */
export function tomlServers(text) {
  const servers = {};
  let at = null;
  const value = (raw) => {
    const s = raw.trim();
    if (/^'[^']*'/.test(s)) return s.match(/^'([^']*)'/)[1];
    if (/^"/.test(s)) { try { return JSON.parse(s.match(/^"(?:[^"\\]|\\.)*"/)[0]); } catch { return undefined; } }
    if (s.startsWith('[')) return [...s.matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'/g)].map((m) => value(m[0]));
    if (s.startsWith('{')) return Object.fromEntries([...s.matchAll(/([\w-]+|"[^"]+")\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/g)].map((m) => [m[1].replace(/^"|"$/g, ''), value(m[2])]));
    return s.startsWith('true') ? true : s.startsWith('false') ? false : undefined;
  };
  // Without comments; a # inside quotes is not one.
  const lines = text.split(/\r?\n/).map((l) => l.replace(/("(?:[^"\\]|\\.)*"|'[^']*')|#.*$/g, (_, quoted) => quoted || ''));
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const table = line.match(/^\[([^[\]]+)\]/);
    if (table) {
      const keys = [...table[1].matchAll(/"([^"]+)"|'([^']+)'|([\w-]+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
      at = null;
      if (keys[0] !== 'mcp_servers' || !keys[1]) continue;
      at = (servers[keys[1]] ||= {});
      for (const k of keys.slice(2)) at = (at[k] ||= {});
      continue;
    }
    const pair = at && line.match(/^([\w-]+|"[^"]+")\s*=\s*(.*)$/);
    if (!pair) continue;
    let raw = pair[2];
    while (raw.startsWith('[') && !/\]\s*$/.test(raw) && i + 1 < lines.length) raw += ` ${lines[++i].trim()}`;
    at[pair[1].replace(/^"|"$/g, '')] = value(raw);
  }
  return servers;
}

/** One shape for every app's notation. Null when it cannot be used from outside that app. */
function normalize(raw) {
  if (!raw || typeof raw !== 'object' || raw.disabled === true || raw.enabled === false) return null;
  let missing = false;
  const fill = (v) => String(v).replace(/\$\{(?:env:)?([A-Za-z_]\w*)(?::-([^}]*))?\}/g, (_, name, fallback) => process.env[name] ?? fallback ?? ((missing = true), '')).replace(/\$\{[^}]*\}/g, () => ((missing = true), ''));
  const map = (o) => (o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, fill(v)])) : undefined);
  const url = raw.url || raw.serverUrl || raw.httpUrl;
  let out = null;
  if (url) {
    const headers = map(raw.headers || raw.http_headers) || {};
    if (raw.bearer_token_env_var && process.env[raw.bearer_token_env_var]) headers.Authorization = `Bearer ${process.env[raw.bearer_token_env_var]}`;
    out = { url: fill(url), headers, sse: raw.type === 'sse' || undefined };
  } else if (typeof raw.command === 'string' && raw.command.trim()) {
    out = { command: fill(raw.command), args: (Array.isArray(raw.args) ? raw.args : []).map(fill), env: map(raw.env), cwd: raw.cwd ? fill(raw.cwd) : undefined };
  }
  return missing ? null : out;
}

/** The MCP servers set up in the human's AI apps: [{ name, apps, config }]. Crewroom itself is left out. */
export function findServers(projectRoot, { home = process.env.CREWROOM_CLAUDE_HOME ? path.dirname(process.env.CREWROOM_CLAUDE_HOME) : os.homedir() } = {}) {
  const found = new Map();
  const add = (app, servers) => {
    for (const [name, raw] of Object.entries(servers && typeof servers === 'object' ? servers : {})) {
      const key = serverName(name);
      const config = key && normalize(raw);
      if (!config || key === 'crewroom' || /crewroom(\.js)?$/.test([config.command, ...(config.args || [])][1] || '')) continue;
      if (!found.has(key)) found.set(key, { name: key, apps: [], config });
      if (!found.get(key).apps.includes(app)) found.get(key).apps.push(app);
    }
  };
  const claude = readJson(path.join(home, '.claude.json')) || {};
  add('Claude Code', claude.mcpServers);
  for (const [dir, p] of Object.entries(claude.projects || {})) if (sameFolder(dir, projectRoot)) add('Claude Code', p?.mcpServers);
  add('this project', readJson(path.join(projectRoot, '.mcp.json'))?.mcpServers);
  for (const app of APPS) {
    if (!app.files) continue;
    for (const file of app.files()) {
      if (!fs.existsSync(file)) continue;
      try {
        add(app.label, app.type === 'toml' ? tomlServers(fs.readFileSync(file, 'utf8')) : readJson(file)?.[app.key]);
      } catch {}
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** "mcp: npx -y some-server" or an address, as an AI may suggest it. */
export function parseServer(text) {
  const s = String(text).replace(/^mcp:\s*/i, '').trim();
  if (/^https?:\/\//i.test(s)) return { url: s.split(/\s/)[0], headers: {} };
  const words = [...s.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
  return words.length ? { command: words[0], args: words.slice(1) } : null;
}

/** The whole command, for one that an AI may have written: the human must see what would run. Only keys are left out. */
export function fullCommand(config) {
  const env = Object.keys(config.env || {});
  const text = config.url ? config.url.replace(/([?&][^=&]*(?:key|token|secret|auth)[^=&]*=)[^&]+/gi, '$1…')
    : [config.command, ...(config.args || [])].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ').replace(/((?:key|token|secret|password)["']?[=\s:]+)\S+/gi, '$1…');
  return `${text}${env.length ? ` (sets ${env.join(', ')})` : ''}`;
}

/** For the human to recognise it, without the keys that may be in its arguments. */
export function describeServer(config) {
  if (config.url) {
    try { return new URL(config.url).host; } catch { return 'a web address'; }
  }
  const name = path.basename(config.command).replace(/\.(exe|cmd|bat)$/i, '');
  const what = (config.args || []).find((a) => !a.startsWith('-') && !['run', 'exec', '/c', 'tool', 'dlx'].includes(a) && !/[=]/.test(a) && a.length < 120);
  return [name, what && (/[\\/]/.test(what) && !what.startsWith('@') ? path.basename(what) : what)].filter(Boolean).join(' ');
}

/** One of the human's own servers in short; one from a file in the project, which any AI can write, in full. */
export const showServer = ({ config, apps }) => (apps[0] === 'this project' ? fullCommand(config) : describeServer(config));

// ---------------- showing tools in few words ----------------

function typeOf(s, depth = 0) {
  if (!s || typeof s !== 'object') return 'any';
  if (s.enum) return s.enum.length <= 8 ? s.enum.map(String).join('|') : `${s.enum.slice(0, 6).join('|')}|…`;
  if (s.const !== undefined) return String(s.const);
  const options = s.anyOf || s.oneOf;
  if (options) return [...new Set(options.map((o) => typeOf(o, depth)).filter((t) => t !== 'null'))].join('|');
  if (s.type === 'array') return `${typeOf(s.items, depth)}[]`;
  if (s.type === 'object' && s.properties && depth < 1) return `{${fields(s, depth + 1)}}`;
  return Array.isArray(s.type) ? s.type.filter((t) => t !== 'null').join('|') : s.type || 'any';
}
const fields = (s, depth = 0) => Object.entries(s?.properties || {}).map(([k, v]) => `${k}${s.required?.includes(k) ? '' : '?'}: ${typeOf(v, depth)}`).join(', ');
const firstSentence = (s, max) => {
  const line = String(s || '').trim().split(/\n/)[0].split(/(?<=[.!?])\s/)[0];
  return line.length > max ? `${line.slice(0, max)}…` : line;
};
export const signature = (t, max = 110) => `${t.name}(${fields(t.inputSchema)})${t.description ? `: ${firstSentence(t.description, max)}` : ''}`;

// ---------------- running them ----------------

export class SharedTools {
  /** file: where commands and keys are kept (null: only in memory). */
  constructor({ projectRoot, file = () => null, log = () => {} }) {
    Object.assign(this, { projectRoot, file, log });
    this.live = new Map(); // name -> { client, tools, queue, idle }
    this.memory = {};
  }

  get configs() {
    return this.file() ? readJson(this.file(), {}) || {} : this.memory;
  }

  setConfig(name, config) {
    const all = { ...this.configs };
    if (config) all[name] = config;
    else delete all[name];
    this.memory = all;
    if (this.file()) writeJson(this.file(), all, { mode: 0o600 });
    this.close(name);
  }

  async _connect(name) {
    const config = this.configs[name];
    if (!config) throw new Error(`"${name}" is no longer set up. The human can share it again.`);
    const client = () => new Client({ name: 'crewroom', version: VERSION });
    const open = async (transport) => {
      const c = client();
      await c.connect(transport, { timeout: START_MS });
      return c;
    };
    if (!config.url) {
      return open(new StdioClientTransport({
        command: config.command, args: config.args || [], cwd: config.cwd || this.projectRoot, stderr: 'ignore',
        env: Object.fromEntries(Object.entries({ ...process.env, ...config.env }).filter(([, v]) => v !== undefined)),
      }));
    }
    const options = { requestInit: { headers: config.headers || {} } };
    const url = new URL(config.url);
    if (config.sse) return open(new SSEClientTransport(url, options));
    try {
      return await open(new StreamableHTTPClientTransport(url, options));
    } catch (err) {
      if (/40[45]|not found|method not allowed/i.test(err.message)) return open(new SSEClientTransport(url, options)); // an older server
      throw /401|403|unauthori/i.test(err.message) ? new Error('it needs a sign-in that only the app it is set up in has') : err;
    }
  }

  async _open(name) {
    let live = this.live.get(name);
    if (!live) {
      live = { queue: Promise.resolve(), active: 0 };
      this.live.set(name, live);
      live.ready = this._connect(name).then(async (client) => {
        live.client = client;
        client.onclose = () => { if (this.live.get(name) === live) this.live.delete(name); };
        live.tools = [];
        let cursor;
        do {
          const page = await client.listTools({ cursor }, { timeout: START_MS });
          live.tools.push(...page.tools);
          cursor = page.nextCursor;
        } while (cursor && live.tools.length < 1000);
        if (this.live.get(name) !== live) await client.close().catch(() => {}); // removed while it was starting
      });
      live.ready.catch(() => { live.client?.close().catch(() => {}); if (this.live.get(name) === live) this.live.delete(name); });
    }
    try {
      await live.ready;
    } catch (err) {
      throw new Error(`${name} did not start: ${err.message}`);
    }
    this._rest(name, live);
    return live;
  }

  /** A server nobody uses for a while is stopped; the next call starts it again. */
  _rest(name, live) {
    clearTimeout(live.idle);
    if (this.live.get(name) !== live) return; // closed, or started anew, in the meantime
    live.idle = setTimeout(() => (live.active ? this._rest(name, live) : this.live.get(name) === live && this.close(name)), IDLE_MS);
    live.idle.unref?.();
  }

  async tools(name) {
    return (await this._open(name)).tools;
  }

  /** The tools as short lines; word: only those with it in their name or description; an exact name: everything about that one. */
  async describe(name, word) {
    const tools = await this.tools(name);
    const exact = word && tools.find((t) => t.name.toLowerCase() === word.toLowerCase());
    if (exact) return { tool: `${name}.${exact.name}`, description: exact.description, args: exact.inputSchema };
    const hits = word ? tools.filter((t) => `${t.name} ${t.description || ''}`.toLowerCase().includes(word.toLowerCase())) : tools;
    if (hits.length > MAX_LISTED) return { server: name, count: hits.length, tools: hits.map((t) => t.name).join(', '), note: `Narrow it down: toolbox list name:"${name}.<word>" shows arguments.` };
    return { server: name, tools: hits.map((t) => signature(t)), note: hits.length ? `Use: toolbox run name:"${name}.<tool>" args:{...}. One tool in full: toolbox list name:"${name}.<tool>".` : `No tool of ${name} matches "${word}".` };
  }

  /** One call at a time per server: most of them drive one program (an editor, a browser) that cannot do two things at once. */
  async call(name, tool, args = {}) {
    const live = await this._open(name);
    const known = live.tools.find((t) => t.name === tool) || live.tools.find((t) => t.name.toLowerCase() === String(tool).toLowerCase());
    if (!known) {
      const near = live.tools.filter((t) => t.name.toLowerCase().includes(String(tool).toLowerCase().split(/[_.-]/)[0])).slice(0, 8);
      throw new Error(`${name} has no tool "${tool}".${near.length ? ` Maybe: ${near.map((t) => t.name).join(', ')}.` : ''}`);
    }
    live.active++;
    const turn = live.queue.then(() => live.client.callTool({ name: known.name, arguments: args }, undefined, { timeout: CALL_MS, resetTimeoutOnProgress: true }));
    live.queue = turn.catch(() => {});
    try {
      const r = await turn;
      let left = MAX_RESULT;
      const content = (r.content || []).flatMap((c) => {
        if (c.type === 'image' && c.data) return [{ type: 'image', data: c.data, mimeType: c.mimeType || 'image/png' }];
        const text = c.type === 'text' ? c.text : c.resource?.text ?? (c.uri || c.resource?.uri || `[${c.type}]`);
        const part = String(text).slice(0, left);
        const cut = part.length < String(text).length;
        left -= part.length;
        return part || cut ? [{ type: 'text', text: cut ? `${part}\n…[cut: ${String(text).length} characters; ask for less]` : part }] : [];
      });
      if (!content.length) content.push({ type: 'text', text: r.structuredContent ? JSON.stringify(r.structuredContent).slice(0, MAX_RESULT) : 'Done (no output).' });
      return { content, isError: !!r.isError };
    } catch (err) {
      const hint = /-32602|invalid (arguments|params)/i.test(`${err.code} ${err.message}`) ? ` Expected: ${signature(known, 0)}` : '';
      throw new Error(`${name}.${known.name}: ${err.message}${hint}`);
    } finally {
      live.active--;
      this._rest(name, live);
    }
  }

  close(name) {
    const live = this.live.get(name);
    if (!live) return;
    this.live.delete(name);
    clearTimeout(live.idle);
    live.client?.close().catch(() => {});
  }

  closeAll() {
    for (const name of [...this.live.keys()]) this.close(name);
  }
}
