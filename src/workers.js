// The AI command-line apps installed on this computer (Claude Code, Codex, Gemini CLI, OpenCode, or
// any command), run without a window: one fresh process per job, the prompt on stdin, the answer
// on stdout. The hub starts them (agents.js); each uses the sign-in it already has.

import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WIN = process.platform === 'win32';
const MAX_RUN_MS = 30 * 60_000;
const MAX_SILENCE_MS = 10 * 60_000;
const OLLAMA = 'http://127.0.0.1:11434';

/**
 * read: look only. edit: also change files in the project. full: also run any command.
 * parse(event, out) gets each JSON line; out has text, usage, costUsd, error and activity(label, {file, writes}).
 */
export const CLIS = {
  'claude-code': {
    label: 'Claude Code', bin: 'claude', install: 'npm install -g @anthropic-ai/claude-code', signIn: 'run "claude" once in a terminal and sign in',
    args: ({ access, model, noTools }) => [
      '-p', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--permission-prompts', 'none',
      ...(access === 'full'
        ? ['--permission-mode', 'acceptEdits', '--allowedTools', WIN ? 'Bash,PowerShell' : 'Bash']
        : ['--restricted', '--permission-mode', access === 'edit' ? 'acceptEdits' : 'dontAsk', '--tools', noTools ? '' : access === 'edit' ? 'Read,Edit,Write,Glob,Grep' : 'Read,Glob,Grep']),
      ...(model ? ['--model', model] : []),
    ],
    parse(e, out) {
      if (e.type === 'assistant') {
        for (const c of e.message?.content || []) if (c.type === 'tool_use') out.activity(...toolLabel(c.name, c.input));
      } else if (e.type === 'result') {
        out.text = e.result || '';
        out.usage = { in: (e.usage?.input_tokens || 0) + (e.usage?.cache_read_input_tokens || 0) + (e.usage?.cache_creation_input_tokens || 0), out: e.usage?.output_tokens };
        out.costUsd = e.total_cost_usd;
        // "subtype" can say success while the call was refused, so is_error decides.
        if (e.is_error) out.error = e.result || (e.errors || []).join('; ') || e.subtype || 'failed';
      }
    },
  },
  codex: {
    label: 'Codex', bin: 'codex', install: 'npm install -g @openai/codex@latest', signIn: 'run "codex login" in a terminal',
    args: ({ access, model }) => [
      'exec', '--json', '--ephemeral', '--skip-git-repo-check',
      '-s', access === 'full' ? 'danger-full-access' : access === 'edit' ? 'workspace-write' : 'read-only',
      // A worker must not join the room a second time through its own Crewroom connection.
      ...(codexHasCrewroom() ? ['-c', 'mcp_servers.crewroom.enabled=false'] : []),
      ...(model ? ['-m', model] : []), '-',
    ],
    parse(e, out) {
      const item = e.item || {};
      if (e.type === 'item.completed' && item.type === 'agent_message') out.text = item.text || '';
      else if (e.type === 'item.started' && item.type === 'command_execution') out.activity(`running ${String(item.command || '').slice(0, 80)}`);
      else if (e.type === 'item.completed' && item.type === 'file_change') for (const c of item.changes || []) out.activity(`editing ${base(c.path)}`, { file: c.path, writes: true });
      else if (e.type === 'turn.completed') out.usage = { in: e.usage?.input_tokens, out: e.usage?.output_tokens };
      else if (e.type === 'turn.failed') out.error = e.error?.message || 'the turn failed';
      else if (e.type === 'error') out.lastError = e.message; // may be followed by a successful retry
    },
  },
  'gemini-cli': {
    label: 'Gemini CLI', bin: 'gemini', install: 'npm install -g @google/gemini-cli', signIn: 'run "gemini" once in a terminal and sign in (personal Google accounts are no longer supported by Google)',
    args: ({ access, model }) => ['-o', 'stream-json', '--approval-mode', access === 'full' ? 'yolo' : access === 'edit' ? 'auto_edit' : 'plan', '--allowed-mcp-server-names', 'none', ...(model ? ['-m', model] : [])],
    parse(e, out) {
      if (e.type === 'message' && e.role === 'assistant') out.text = e.delta ? out.text + (e.content || '') : e.content || '';
      else if (e.type === 'tool_use') {
        out.text = ''; // only what it says after its last tool call is the answer
        out.activity(...toolLabel(e.tool_name, e.parameters));
      } else if (e.type === 'result') {
        out.usage = { in: e.stats?.input_tokens, out: e.stats?.output_tokens };
        if (e.status === 'error') out.error = e.error?.message || 'failed';
      }
    },
  },
  opencode: {
    label: 'OpenCode', bin: 'opencode', install: 'npm install -g opencode-ai', signIn: 'run "opencode auth login" in a terminal', modelHint: 'provider/model',
    // --standalone: a shared background server would ignore the permissions given here.
    args: ({ access, model }) => ['run', '--standalone', '--format', 'json', ...(access === 'full' ? ['--auto'] : []), ...(model ? ['--model', model] : [])],
    env: ({ access }) => ({
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        permissions: [
          { action: '*', resource: '*', effect: 'allow' },
          { action: 'crewroom*', resource: '*', effect: 'deny' },
          { action: 'question', resource: '*', effect: 'deny' },
          ...(access === 'full' ? [] : ['shell', 'external_directory', 'subagent', ...(access === 'edit' ? [] : ['edit'])].map((action) => ({ action, resource: '*', effect: 'deny' }))),
        ],
      }),
    }),
    parse(e, out) {
      const p = e.part || {};
      if (e.type === 'text') out.text = p.text || '';
      else if (e.type === 'tool_use') out.activity(...toolLabel(p.tool, p.state?.input));
      else if (e.type === 'step_finish') {
        const k = p.tokens || {};
        out.usage = { in: (out.usage?.in || 0) + (k.input || 0) + (k.cache?.read || 0) + (k.cache?.write || 0), out: (out.usage?.out || 0) + (k.output || 0) };
        out.costUsd = (out.costUsd || 0) + (p.cost || 0);
      } else if (e.type === 'error') out.error = e.error?.data?.message || e.error?.message || e.error?.name || 'failed';
    },
  },
  'claude-ollama': {
    maxLooks: 12, // small models can go on looking for ever
    label: 'Claude Code + local Ollama model (free)', bin: 'claude', install: 'npm install -g @anthropic-ai/claude-code, and Ollama from ollama.com', signIn: 'start Ollama', needsModel: true, local: true,
    args: (o) => CLIS['claude-code'].args(o),
    env: () => ({ ANTHROPIC_BASE_URL: OLLAMA, ANTHROPIC_AUTH_TOKEN: 'ollama', ANTHROPIC_API_KEY: '' }),
    parse: (e, out) => {
      CLIS['claude-code'].parse(e, out);
      out.costUsd = 0; // Claude Code estimates a price for a model that costs nothing here
    },
  },
  command: { label: 'Another command-line AI', custom: true },
};

const base = (p) => String(p || '').split(/[\\/]/).pop();

function toolLabel(name = '', input = {}) {
  const n = String(name).toLowerCase();
  const file = input?.file_path || input?.path || input?.filePath || input?.absolute_path;
  if (/edit|write|replace|patch/.test(n)) return [`editing ${base(file) || 'files'}`, { file, writes: true }];
  if (/read|view/.test(n)) return [`reading ${base(file) || 'files'}`, { file }];
  if (/bash|shell|command|powershell/.test(n)) return [`running ${String(input?.command || '').slice(0, 80)}`];
  if (/grep|glob|search|find|list/.test(n)) return [`searching ${String(input?.pattern || input?.query || base(file) || '').slice(0, 60)}`];
  return [`using ${name}`];
}

function codexHasCrewroom() {
  try {
    return fs.readFileSync(path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml'), 'utf8').includes('[mcp_servers.crewroom]');
  } catch {
    return false;
  }
}

/** The full path of a program, as the shell would find it. */
function which(bin) {
  const exts = WIN ? ['.exe', '.cmd', '.bat'] : [''];
  for (const dir of (process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    for (const ext of dir ? exts : []) {
      const file = path.join(dir, bin + ext);
      try {
        if (fs.statSync(file).isFile()) return file;
      } catch {}
    }
  }
  return null;
}

/** npm installs .cmd files on Windows; those only start through cmd.exe. Every argument is one of ours or a checked model name. */
function launch(file, args) {
  if (!WIN || !/\.(cmd|bat)$/i.test(file)) return [file, args, {}];
  const quoted = [file, ...args].map((a) => `"${a}"`).join(' ');
  return [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { windowsVerbatimArguments: true }];
}

export const validModel = (m) => /^[\w.:/@+=,[\]-]{1,120}$/.test(m);

/**
 * When the hub was started from inside a Claude Code session, that session's private variables
 * (and its credentials) are in the environment. A worker must use its own sign-in, not those.
 */
export function workerEnv(extra = {}) {
  const env = { ...process.env };
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) {
    for (const k of Object.keys(env)) if (/^(CLAUDE|ANTHROPIC_)/.test(k) && k !== 'CLAUDE_CONFIG_DIR') delete env[k];
  }
  return { ...env, CREWROOM_WORKER: '1', ...extra };
}

const detected = new Map(); // id -> { at, info }

/** Does this one work here? Really starts it, so a broken install is reported as broken. */
export function detectCli(id, { fresh = false } = {}) {
  const known = detected.get(id);
  if (known && !fresh && Date.now() - known.at < 10 * 60_000) return known.info;
  const info = checkCli(id, CLIS[id]);
  detected.set(id, { at: Date.now(), info });
  return info;
}

export const detectClis = (options) => Promise.all(Object.keys(CLIS).map((id) => detectCli(id, options)));

async function checkCli(id, cli) {
  const info = { id, label: cli.label, install: cli.install, signIn: cli.signIn, modelHint: cli.modelHint, needsModel: cli.needsModel, local: cli.local, custom: cli.custom };
  if (cli.custom) return { ...info, ok: true };
  const file = which(cli.bin);
  if (!file) return { ...info, ok: false, problem: 'not installed' };
  const [cmd, args, opts] = launch(file, ['--version']);
  const r = await new Promise((resolve) => {
    execFile(cmd, args, { ...opts, timeout: 20_000, windowsHide: true, env: workerEnv() }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout), stderr: String(stderr) }));
  });
  if (r.err) return { ...info, ok: false, problem: `is installed but does not start: ${(r.stderr.split('\n').find((l) => /^\w*error:|missing|cannot find/i.test(l.trim())) || r.stderr || r.err.message).trim().slice(0, 200)}` };
  const version = r.stdout.match(/\d+\.\d+[\w.-]*/)?.[0];
  if (id === 'claude-ollama') {
    const models = await ollamaModels();
    return models.length ? { ...info, ok: true, version, models } : { ...info, ok: false, problem: 'Ollama is not running or has no models' };
  }
  return { ...info, ok: true, version };
}

export async function ollamaModels() {
  try {
    const r = await (await fetch(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(2500) })).json();
    return (r.models || []).map((m) => m.name);
  } catch {
    return [];
  }
}

/** What to do about a failure: signin = a human has to act, limit = wait, other = try again. */
export function failureKind(message = '') {
  if (/rate.?limit|too many requests|\b429\b|usage limit|limit (reached|exceeded)|hit your .*limit|quota|overloaded|\b529\b/i.test(message)) return 'limit';
  if (/\b401\b|\b402\b|\b403\b|unauthori[sz]ed|not logged in|log ?in\b|sign.?in|api key|authenticat|subscription|billing|payment|credit balance|insufficient|no longer supported/i.test(message)) return 'signin';
  return 'other';
}

/** What an app printed to stderr without its warnings, which say nothing about why it failed. */
export const withoutWarnings = (text) => text.split('\n').filter((l) => !/^\s*(⚠|warn(ing)?\b|\(node:\d+\)|\(Use `node|\[claude-code:)/i.test(l)).join('\n').trim();

function killTree(child) {
  if (WIN) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => {});
  else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}

/**
 * One job, one process. Resolves with { text, usage, costUsd } or { error, kind }.
 * onActivity(label, { file, writes }) reports what it is doing.
 */
export function runCli({ cli, command, access = 'read', model, cwd, prompt, signal, onActivity = () => {}, maxSteps, noTools = false, maxMs = MAX_RUN_MS, silenceMs = MAX_SILENCE_MS }) {
  const adapter = CLIS[cli];
  return new Promise((resolve) => {
    const out = { text: '', usage: {}, costUsd: undefined, error: undefined, activity: (label, more = {}) => { onActivity(label, more); if (maxSteps && ++steps > maxSteps) stop('it kept looking around without answering', 'steps'); } };
    let steps = 0;
    if (signal?.aborted) return resolve({ error: 'stopped', kind: 'stopped' });
    let child;
    const common = { cwd, detached: !WIN, stdio: ['pipe', 'pipe', 'pipe'] };
    if (adapter.custom) {
      child = spawn(command, { ...common, windowsHide: true, shell: true, env: workerEnv({ CREWROOM_ACCESS: access, CREWROOM_MODEL: model || '' }) });
    } else {
      const file = which(adapter.bin);
      if (!file) return resolve({ error: `${adapter.label} is not installed (${adapter.install})`, kind: 'signin' });
      const [cmd, args, opts] = launch(file, adapter.args({ access, model, noTools }));
      child = spawn(cmd, args, { ...common, ...opts, windowsHide: true, env: workerEnv(adapter.env?.({ access })) });
    }
    let stderr = '';
    let rest = '';
    let plain = '';
    let ended = null;
    const stop = (reason, kind = 'other') => {
      if (ended) return;
      ended = { error: reason, kind };
      killTree(child);
    };
    let silence;
    const heard = () => {
      clearTimeout(silence);
      silence = setTimeout(() => stop(`no output for ${Math.round(silenceMs / 60_000)} minutes`), silenceMs);
    };
    const total = setTimeout(() => stop(`still not finished after ${Math.round(maxMs / 60_000)} minutes`), maxMs);
    const onAbort = () => stop('stopped', 'stopped');
    signal?.addEventListener('abort', onAbort, { once: true });
    heard();
    const line = (text) => {
      if (adapter.custom) return void (plain = (plain + text + '\n').slice(-200_000));
      let event;
      try {
        event = JSON.parse(text);
      } catch {
        return void (plain = `${plain}${text}\n`.slice(-4000));
      }
      if (event && typeof event === 'object') adapter.parse(event, out);
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      heard();
      const lines = (rest + chunk).split(/\r?\n/);
      rest = lines.pop();
      lines.forEach(line);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { heard(); stderr = (stderr + chunk).slice(-4000); });
    child.stdin.on('error', () => {}); // it may exit before reading everything
    child.stdin.end(prompt);
    let finished = false;
    const finish = (code, spawnError) => {
      if (finished) return;
      finished = true;
      clearTimeout(silence);
      clearTimeout(total);
      signal?.removeEventListener('abort', onAbort);
      if (rest) line(rest);
      if (ended) return resolve(ended);
      const text = (adapter.custom ? plain : out.text).trim();
      const said = withoutWarnings(stderr);
      const error = spawnError || out.error || (code !== 0 && !text ? out.lastError || said || plain.trim() || `exit code ${code}` : !text ? out.lastError || said.slice(-500) || 'it gave no answer' : null);
      if (error) resolve({ error: String(error).slice(-600), kind: failureKind(error), usage: out.usage, costUsd: out.costUsd });
      else resolve({ text, usage: out.usage, costUsd: out.costUsd });
    };
    child.on('error', (err) => finish(-1, err.message));
    child.on('close', (code) => finish(code));
  });
}
