// Members the hub runs by itself: AI command-line apps on this computer (Claude Code, Codex,
// Gemini CLI, OpenCode, any command; see workers.js) and models behind an API (OpenAI, Anthropic,
// Perplexity, local Ollama...). Nobody has to keep a chat open for them. Waiting, picking the next
// task, reserving files, checks, retries and reviews are plain code and cost nothing; a model is
// started only for a real job, each time with a fresh and small context.

import fs from 'node:fs';
import path from 'node:path';
import { HUMAN, HUMAN_ID, isRemote } from './room.js';
import { readJson, writeJson } from './util.js';
import { CLIS, detectCli, failureKind, runCli, validModel } from './workers.js';
import { chatPrompt, planPrompt, reviewPrompt, taskPrompt } from './prompts.js';

export const PROVIDERS = {
  perplexity: { label: 'Perplexity (Sonar API)', baseUrl: 'https://api.perplexity.ai', model: 'sonar', caps: ['web-search', 'research'] },
  openai: { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', caps: [] },
  deepseek: { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', caps: [] },
  openrouter: { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'openrouter/auto', caps: [] },
  groq: { label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile', caps: [] },
  ollama: { label: 'Ollama (local, free)', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3.1', caps: [], noKey: true },
  lmstudio: { label: 'LM Studio (local, free)', baseUrl: 'http://127.0.0.1:1234/v1', model: 'local-model', caps: [], noKey: true },
  anthropic: { label: 'Anthropic (Claude API)', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-5-6', caps: [], anthropic: true },
  custom: { label: 'Other OpenAI-compatible API', baseUrl: '', model: '', caps: [] },
};

const ACCESS = ['read', 'edit', 'full'];
const MAX_TRIES = 3; // the same job failing this often is given up
const COOL_MS = 15 * 60_000; // pause after a usage limit
const IDLE_CHECK_MS = 30_000;
const STEAL_AFTER_MS = 20_000; // "auto" work waiting behind a busy worker goes to a free one
const MAX_AGENT_CHAT = 3; // answers in a row that only other hub-run members asked for
const LIVE_LINES = 200;

export class AgentRunner {
  constructor(room, { log = () => {} } = {}) {
    this.room = room;
    this.log = log;
    this.loops = new Map(); // memberId -> loop state
    this.live = new Map(); // memberId -> { title, since, until, lines }
    this.runs = []; // start times of the last hour, for the hourly limit
    const inProject = path.join(room.dataDir, 'agents.json');
    this.keysFile = room.keysFile('.agents') || inProject;
    // Older versions kept the API keys in the project, where every AI can read them.
    if (this.keysFile !== inProject && fs.existsSync(inProject)) {
      const old = readJson(inProject);
      if (old && Object.keys(old).length) writeJson(this.keysFile, { ...old, ...readJson(this.keysFile) }, { mode: 0o600 });
      fs.rmSync(inProject);
    }
    this.retryMs = 5000;
    room.on('change', (kind) => {
      for (const [id, loop] of this.loops) {
        if (!room.s.members[id]) this.remove(id); // kicked or merged: stop it and delete its key
        else {
          if (loop.job && !this._stillWanted(room.s.members[id], loop.job)) loop.run?.abort();
          if (!['member', 'links', 'usage'].includes(kind)) loop.wake();
        }
      }
    });
  }

  _keys() {
    try { return JSON.parse(fs.readFileSync(this.keysFile, 'utf8')); } catch { return {}; }
  }

  _saveKey(memberId, secret) {
    const keys = this._keys();
    if (secret) keys[memberId] = secret; else delete keys[memberId];
    fs.mkdirSync(path.dirname(this.keysFile), { recursive: true });
    fs.writeFileSync(this.keysFile, JSON.stringify(keys, null, 2), { mode: 0o600 });
  }

  // ---------------- adding and removing ----------------

  /** Human: add hub-run members. count > 1 adds several that work at the same time. */
  async add({ name, provider = 'custom', model, baseUrl, apiKey, command, capabilities, access, count = 1, lead = false }) {
    const cli = CLIS[provider];
    const preset = cli || PROVIDERS[provider];
    if (!preset) throw new Error(`Unknown provider "${provider}".`);
    const mdl = String(model || preset.model || '').trim();
    if (mdl && !validModel(mdl)) throw new Error('That model name has characters that are not allowed.');
    const level = access || (cli ? 'edit' : 'read');
    if (!ACCESS.includes(level)) throw new Error('access must be read, edit or full.');
    const agent = { provider, cli: cli ? provider : undefined, model: mdl, access: level, calls: 0, tokensIn: 0, tokensOut: 0 };
    if (cli) {
      const found = await detectCli(provider);
      if (!found.ok) throw new Error(`${cli.label} ${found.problem}. Install: ${cli.install}`);
      if (cli.needsModel && !mdl) throw new Error(`Pick a model${found.models ? `: ${found.models.join(', ')}` : ''}.`);
      if (cli.custom && !String(command || '').trim()) throw new Error('Enter the command to run. It gets the prompt on stdin and prints its answer.');
    } else {
      if (level === 'full') throw new Error('A model behind an API cannot run commands; use read or edit.');
      agent.baseUrl = String(baseUrl || preset.baseUrl || '').replace(/\/+$/, '');
      if (!/^https?:\/\//.test(agent.baseUrl)) throw new Error('A base URL (https://...) is required for this provider.');
      if (!apiKey && !preset.noKey) throw new Error('An API key is required for this provider.');
      if (!mdl) throw new Error('Pick a model.');
    }
    const caps = capabilities ? String(capabilities).split(',').map((c) => c.trim()).filter(Boolean) : preset.caps || [];
    const total = Math.min(Math.max(Math.round(Number(count)) || 1, 1), 8);
    const added = [];
    for (let i = 0; i < total; i++) {
      const r = await this.room.call('join', null, {
        name: this._freeName(name || (cli?.custom ? 'Worker' : preset.label.replace(/ \(.*| \+.*/, ''))), app: cli ? cli.label : `${preset.label} API`, model: mdl || undefined, capabilities: caps,
        via: cli ? 'worker (run by the hub)' : 'api (always on)', listen: 'focus',
        // Someone has to plan: with nobody leading, the first worker does.
        lead: lead || (!!cli && !this.room.s.members[this.room.s.leadId]),
      });
      const member = this.room.memberByToken(r.your_token);
      member.agent = { ...agent };
      member.phase = 'listening';
      member.cursor = this.room.s.seq; // answering old history would cost money for nothing
      this._saveKey(member.id, cli?.custom ? String(command).trim() : apiKey || '');
      this.start(member.id);
      added.push(member.name);
    }
    this.room._changed('member');
    return { name: added[0], names: added, provider, model: mdl, access: level };
  }

  _freeName(wanted) {
    const base = String(wanted).trim().replace(/^@/, '').slice(0, 28) || 'Worker';
    for (let n = 1; ; n++) {
      const name = n === 1 ? base : `${base} ${n}`;
      if (!this.room.memberByName(name)) return name;
    }
  }

  /** Human: change what a worker may do, or its model. */
  update(memberId, { access, model }) {
    const m = this.room.s.members[memberId];
    if (!m?.agent) throw new Error('No such worker.');
    if (access !== undefined) {
      if (!ACCESS.includes(access) || (access === 'full' && !m.agent.cli)) throw new Error('access must be read, edit or full (full only for command-line apps).');
      m.agent.access = access;
    }
    if (model !== undefined) {
      const mdl = String(model).trim();
      if (mdl && !validModel(mdl)) throw new Error('That model name has characters that are not allowed.');
      m.agent.model = mdl;
      m.model = mdl || undefined;
    }
    this.room._changed('member');
    return { name: m.name, access: m.agent.access, model: m.agent.model };
  }

  liveOutput(memberId) {
    return this.live.get(memberId) || { lines: [] };
  }

  remove(memberId) {
    this.stop(memberId);
    this.live.delete(memberId);
    this._saveKey(memberId, null);
  }

  startAll() {
    for (const m of Object.values(this.room.s.members)) if (m.agent) this.start(m.id);
  }

  stopAll() {
    for (const id of [...this.loops.keys()]) this.stop(id);
  }

  stop(memberId) {
    const loop = this.loops.get(memberId);
    if (!loop) return;
    this.loops.delete(memberId);
    loop.stopped = true;
    loop.run?.abort();
    loop.wake();
  }

  // ---------------- the loop ----------------

  start(memberId) {
    if (this.loops.has(memberId)) return;
    const loop = { stopped: false, job: null, run: null, fails: new Map(), chatter: 0, wake: () => {} };
    this.loops.set(memberId, loop);
    this._loop(memberId, loop).catch((err) => this.log(`worker ${memberId} stopped: ${err.stack || err}`));
  }

  async _loop(id, loop) {
    const { room } = this;
    while (!loop.stopped && !room._closed) {
      const m = room.s.members[id];
      if (!m?.agent) return;
      m.lastSeen = Date.now();
      const job = this._nextJob(m, loop);
      const over = job ? this._overLimit() : 0;
      if (!job || over) {
        await this._idle(m, loop, over || IDLE_CHECK_MS);
        continue;
      }
      loop.job = job;
      try {
        await this[`_do_${job.type}`](m, job, loop);
      } catch (err) {
        if (loop.stopped || room._closed) return;
        this.log(`worker ${m.name}, ${job.type}: ${err.stack || err}`);
        if (this._failedOften(loop, job)) this._skip(m, job, err.message);
        await this._idle(m, loop, this.retryMs);
      } finally {
        loop.job = null;
        loop.run = null;
        delete m._running;
        delete m.lastAction; // or the team sees yesterday's work as what it is doing now
      }
    }
  }

  /** Sleep until something in the room changes (or the time is up). */
  async _idle(m, loop, ms) {
    m._waiting = (m._waiting || 0) + 1;
    m.phase = 'listening';
    this.room.emit('change', 'member');
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      loop.wake = () => { clearTimeout(timer); setTimeout(resolve, 200); }; // a moment, so a burst arrives together
      if (loop.stopped) loop.wake();
    });
    loop.wake = () => {};
    m._waiting = Math.max(0, m._waiting - 1);
  }

  /** What to do now: messages in order, then tasks. null = nothing. */
  _nextJob(m, loop) {
    const { room } = this;
    if (room.s.paused || m.paused || (m.agent.coolUntil || 0) > Date.now()) return null;
    const upTo = room.s.seq;
    const waiting = room.s.messages.filter((x) => x.seq > m.cursor && !x.deleted && room._relevantFor(m, x) && this._needsMe(m, x));
    while (waiting.length) {
      const x = waiting[0];
      const t = room.s.tasks[x.taskId];
      if (x.kind === 'goal') {
        if (waiting.some((y) => y !== x && y.kind === 'goal') || !this._stillWanted(m, { type: 'goal', goal: room.s.goal?.id })) { waiting.shift(); continue; }
        return { type: 'goal', key: `g${x.seq}`, goal: room.s.goal.id, upTo: x.seq };
      }
      if (x.kind === 'review') {
        const job = { type: 'review', key: `r${x.seq}`, task: t, upTo: x.seq };
        if (!this._stillWanted(m, job)) { waiting.shift(); continue; }
        return job;
      }
      const end = waiting.findIndex((y) => ['goal', 'review'].includes(y.kind));
      const messages = end < 0 ? waiting : waiting.slice(0, end);
      if (messages.every((y) => room.s.members[y.from]?.agent)) {
        if (loop.chatter >= MAX_AGENT_CHAT) { waiting.splice(0, messages.length); continue; }
      } else loop.chatter = 0;
      return { type: 'chat', key: `m${messages.at(-1).seq}`, messages, upTo: end < 0 ? upTo : messages.at(-1).seq };
    }
    m.cursor = Math.max(m.cursor, upTo);
    const t = this._nextTask(m);
    return t ? { type: 'task', key: t.id, task: t } : null;
  }

  _needsMe(m, x) {
    const { room } = this;
    if (x.digest || (x.from !== HUMAN_ID && isRemote(room.s.members[x.from]) && !room.s.settings.remoteWork)) return false;
    if (x.kind === 'goal' || x.kind === 'review' || x.kind === 'result') return x.to === m.id;
    if (x.kind === 'system' || x.kind === 'task') return false; // tasks are found by _nextTask
    if (x.to === m.id || (x.team && x.to === null)) return true;
    if (room._mentions(x.text, m) || /@(everyone|all)\b/i.test(x.text)) return true;
    if (x.replyTo && room.s.messages.find((y) => y.seq === x.replyTo)?.from === m.id) return true;
    // Said by the human to nobody in particular: one answers, not everybody.
    return x.from === HUMAN_ID && x.to === null && !/@\S/.test(x.text) && this._spokesperson() === m.id;
  }

  _spokesperson() {
    const { room } = this;
    const lead = room.s.members[room.s.leadId];
    if (lead && !lead.paused && room.isOnline(lead)) return lead.id;
    return Object.values(room.s.members).find((m) => m.agent && !m.paused)?.id;
  }

  _nextTask(m) {
    const { room } = this;
    const free = (t) => (t.files || []).every((f) => !room._claimAgainst(f, (c) => c.taskId !== t.id));
    const able = (t) => room._canDo(m, t) && (t.from === HUMAN_ID || room._mayUseWorkers({ id: t.from })) && free(t);
    const tasks = Object.values(room.s.tasks);
    const mine = tasks.find((t) => ['assigned', 'in_progress'].includes(t.status) && (t.owner || t.to) === m.id && able(t));
    if (mine) return mine;
    const open = tasks.find((t) => t.status === 'open' && !t.to && this._skilled(m, t) && able(t));
    if (open) return open;
    // Automatically handed-out work that waits behind something else its owner is doing.
    return tasks.find((t) => {
      if (t.status !== 'assigned' || t.auto === undefined || t.to === m.id || Date.now() - t.updatedAt < STEAL_AFTER_MS || !this._skilled(m, t) || !able(t)) return false;
      const owner = room.s.members[t.to];
      return !owner || (owner.agent && tasks.some((x) => x !== t && x.owner === owner.id && ['in_progress', 'assigned'].includes(x.status)));
    });
  }

  _skilled(m, t) {
    const want = (t.auto || '').toLowerCase();
    return !want || (m.capabilities || []).some((c) => c.toLowerCase().includes(want) || want.includes(c.toLowerCase()));
  }

  /** false = the result would be useless now, so a running job is stopped. */
  _stillWanted(m, job) {
    const { room } = this;
    if (m.paused) return false;
    if (job.type === 'goal') return room.s.goal?.id === job.goal && room.s.goal.plannerId === m.id && ['planning', 'checking'].includes(room.s.goal.status);
    if (job.type === 'review') return !!job.task && job.task.status === 'done' && job.task.reviewer === m.id && !room._isSettled(job.task);
    if (job.type === 'task') return !job.taken || (job.task.status === 'in_progress' && job.task.owner === m.id);
    return true;
  }

  /** Milliseconds to wait when this room used up its worker runs for the hour. */
  _overLimit() {
    const max = this.room.s.settings.workerRunsPerHour || 60;
    this.runs = this.runs.filter((t) => t > Date.now() - 3600_000);
    if (this.runs.length < max) return 0;
    if (!(this._toldLimit > Date.now() - 3600_000)) {
      this._toldLimit = Date.now();
      this.room._system(`⏳ The workers reached the limit of ${max} runs per hour and continue when it allows. You can raise it in Settings.`, HUMAN_ID);
    }
    return Math.max(1000, this.runs[0] + 3600_000 - Date.now());
  }

  // ---------------- running a model ----------------

  async _run(m, prompt, access, loop, title, taskId, noTools = false) {
    const { room } = this;
    const a = m.agent;
    const since = Date.now();
    const live = { title, since, lines: [] };
    this.live.set(m.id, live);
    this.runs.push(since);
    loop.run = new AbortController();
    m._running = { taskId, since };
    m.phase = 'working';
    m.lastAction = title;
    room._changed('member');
    let shown = 0;
    const onActivity = (label, { file, writes } = {}) => {
      live.lines.push({ ts: Date.now(), text: label });
      if (live.lines.length > LIVE_LINES) live.lines.shift();
      if (writes && file && taskId) this._touched(m, room.s.tasks[taskId], file);
      m.lastAction = label;
      m.lastSeen = Date.now();
      if (Date.now() - shown > 700) {
        shown = Date.now();
        room.emit('change', 'member');
      }
    };
    const secret = this._keys()[m.id];
    const run = (options) => runCli({ cli: a.cli, command: secret, access, model: a.model, cwd: room.projectRoot, prompt: text(), signal: loop.run.signal, onActivity, ...options });
    const text = () => (typeof prompt === 'function' ? prompt() : prompt);
    m._noTools = noTools; // the prompt then holds the files
    let r = a.cli ? await run({ noTools, maxSteps: access === 'read' ? CLIS[a.cli].maxLooks : undefined }) : await runApi(a, secret, text(), loop.run.signal);
    if (r.kind === 'steps') {
      // It kept looking around without answering: once more with the files in the prompt and no tools.
      live.lines.push({ ts: Date.now(), text: 'answers without tools now' });
      m._noTools = true;
      r = await run({ noTools: true });
    }
    delete m._noTools;
    a.calls = (a.calls || 0) + 1;
    a.tokensIn = (a.tokensIn || 0) + (r.usage?.in || 0);
    a.tokensOut = (a.tokensOut || 0) + (r.usage?.out || 0);
    if (r.costUsd) a.costUsd = (a.costUsd || 0) + r.costUsd;
    live.until = Date.now();
    live.lines.push({ ts: Date.now(), text: r.error ? `failed: ${r.error}` : 'finished' });
    live.answer = String(r.text || '').slice(0, 4000);
    delete m._running;
    m.lastSeen = Date.now();
    if (loop.run.signal.aborted) return { error: 'stopped', kind: 'stopped' };
    if (r.kind === 'signin') this._needsHuman(m, r.error);
    if (r.kind === 'limit') {
      a.coolUntil = Date.now() + COOL_MS;
      room._system(`⏳ ${m.name} reached a usage limit and tries again at ${new Date(a.coolUntil).toTimeString().slice(0, 5)}: ${r.error.slice(0, 200)}`, HUMAN_ID);
    }
    room._changed('member');
    return r;
  }

  /** It changed a file nobody reserved: reserve it now, so the others see it and the diff counts it. */
  _touched(m, t, file) {
    const { room } = this;
    try {
      const { rel } = room.safePath(path.relative(room.projectRoot, path.resolve(room.projectRoot, file)));
      if (t && !room._claimAgainst(rel, () => true)) room.s.claims[rel] = { memberId: m.id, ts: Date.now(), note: t.id, taskId: t.id };
    } catch {}
  }

  _needsHuman(m, why) {
    const { room } = this;
    const fix = CLIS[m.agent.cli]?.signIn;
    m.paused = { by: 'system', reason: String(why).slice(0, 300), ts: Date.now() };
    room._system(`⚠ ${m.name} cannot work until you fix this: ${String(why).slice(0, 400)}${fix ? `\nTo sign in: ${fix}.` : ''} Then resume it.`, HUMAN_ID);
  }

  _failedOften(loop, job) {
    const n = (loop.fails.get(job.key) || 0) + 1;
    loop.fails.set(job.key, n);
    if (n < MAX_TRIES) return false;
    loop.fails.delete(job.key);
    return true;
  }

  /** Handles a failed run. true = the job stays and is tried again later. */
  async _failed(m, r, job, loop) {
    if (r.kind !== 'other') return true; // stopped, waiting for the human, or cooling down
    this.log(`worker ${m.name}: ${r.error}`);
    if (this._failedOften(loop, job)) return false;
    await this._idle(m, loop, this.retryMs * 2 ** (loop.fails.get(job.key) - 1));
    return true;
  }

  /** Given up on a job: say so and move on, so one bad job cannot block a worker forever. */
  _skip(m, job, why) {
    const { room } = this;
    if (job.upTo) m.cursor = Math.max(m.cursor, job.upTo);
    if (job.type === 'chat') room._system(`⚠ ${m.name} could not answer: ${String(why).slice(0, 300)}`, HUMAN_ID);
    else if (job.type === 'goal' && this._stillWanted(m, job)) room._goalStuck(`${m.name} could not plan it: ${String(why).slice(0, 600)}`);
    else if (job.type === 'review' && this._stillWanted(m, job)) {
      job.task.reviewer = undefined;
      room._system(`⚠ ${job.task.id} was accepted without a review: ${m.name} could not review it (${String(why).slice(0, 200)}).`, null, { quiet: true });
      room._settled(job.task);
    } else if (job.type === 'task' && job.task.owner === m.id && job.task.status === 'in_progress') {
      room.call('finish_task', m, { task_id: job.task.id, status: 'blocked', result: `Could not finish after ${MAX_TRIES} tries: ${String(why).slice(0, 1000)}` }).catch(() => {});
    }
    room._changed('message');
  }

  _answered(m, job, loop) {
    loop.fails.delete(job.key);
    if (job.upTo) m.cursor = Math.max(m.cursor, job.upTo);
  }

  // ---------------- jobs ----------------

  async _do_task(m, job, loop) {
    const { room } = this;
    const t = job.task;
    if (t.status === 'assigned' && t.to !== m.id) t.to = t.owner = m.id; // taken over from a busy worker
    if (t.status !== 'in_progress') await room.call('take_task', m, { task_id: t.id });
    job.taken = true;
    const access = room._canDo(m, { ...t, files: ['x'] }) && !['review', 'question', 'research'].includes(t.kind) ? m.agent.access : m.agent.access === 'full' ? 'full' : 'read';
    const r = await this._run(m, taskPrompt(room, m, t), access, loop, `working on ${t.id}: ${t.title}`, t.id);
    if (!room.s.members[m.id] || t.owner !== m.id || t.status !== 'in_progress') return; // taken away or cancelled meanwhile
    if (r.error) {
      const again = await this._failed(m, r, job, loop);
      if (!again) return this._skip(m, job, r.error);
      if (t.owner === m.id && t.status === 'in_progress') room._putBack(t, { reassign: ['signin', 'limit'].includes(r.kind) });
      return;
    }
    const answer = parseAnswer(r.text);
    let status = answer.status === 'blocked' ? 'blocked' : 'done';
    let result = String(answer.result || answer.text || '').trim().slice(0, 15_000) || '(no report)';
    if (!m.agent.cli && access !== 'read') {
      const { written, problems } = await this._writeFiles(m, r.text);
      if (problems.length) [status, result] = ['blocked', `${result}\nNot written: ${problems.join('; ')}`];
      else if (written.length) result += `\nWrote ${written.join(', ')}.`;
      else if (status === 'done' && t.files?.length) [status, result] = ['blocked', `${result}\n(It wrote no files.)`];
    }
    loop.fails.delete(job.key);
    await this._remember(m, answer.remember);
    await room.call('finish_task', m, { task_id: t.id, status, result });
  }

  async _do_goal(m, job, loop) {
    const { room } = this;
    let problem;
    for (let attempt = 1; ; attempt++) {
      // With tools at hand, small models start on the work instead of planning it. So does any model whose first plan was no plan.
      const noTools = attempt > 1 || !!CLIS[m.agent.cli]?.local;
      const r = await this._run(m, () => planPrompt(room, m, problem), 'read', loop, room.s.goal.status === 'planning' ? 'planning the goal' : 'checking the result against the goal', undefined, noTools);
      if (r.error) {
        if (!(await this._failed(m, r, job, loop))) this._skip(m, job, r.error);
        return;
      }
      if (!this._stillWanted(m, job)) return;
      const a = parseAnswer(r.text);
      try {
        // Nothing was done yet, so "done" is more likely a mistake. Said twice, it stands: the goal may have been true all along.
        if (a.goal_done && attempt === 1 && !Object.values(room.s.tasks).some((x) => x.goal === room.s.goal.id)) throw new Error('no task of this goal has been done yet. Answer with "tasks", unless the files already show that the goal is reached.');
        if (a.goal_done) await room.call('finish_goal', m, { summary: textOf(a.goal_done) });
        else if (a.goal_stuck) await room.call('finish_goal', m, { summary: textOf(a.goal_stuck), status: 'stuck' });
        else if (Array.isArray(a.tasks) && a.tasks.length) await room.call('plan', m, { tasks: a.tasks });
        else throw new Error('it held no JSON object with "tasks", "goal_done" or "goal_stuck".');
        return this._answered(m, job, loop);
      } catch (err) {
        if (!this._stillWanted(m, job)) return this._answered(m, job, loop);
        problem = err.message;
        this.log(`worker ${m.name}: its plan was not usable: ${problem}`);
        if (attempt >= MAX_TRIES) return this._skip(m, job, problem);
      }
    }
  }

  async _do_review(m, job, loop) {
    const { room } = this;
    const t = job.task;
    let problem;
    for (let attempt = 1; ; attempt++) {
      const r = await this._run(m, () => reviewPrompt(room, m, t, problem), 'read', loop, `reviewing ${t.id}: ${t.title}`);
      if (r.error) {
        if (!(await this._failed(m, r, job, loop))) this._skip(m, job, r.error);
        return;
      }
      if (!this._stillWanted(m, job)) return;
      const a = parseAnswer(r.text);
      if (['approve', 'changes'].includes(a.verdict) && (a.verdict === 'approve' || a.note)) {
        await room.call('review_task', m, { task_id: t.id, verdict: a.verdict, note: a.note, rating: a.rating });
        return this._answered(m, job, loop);
      }
      problem = 'it held no JSON object with "verdict": "approve" or "changes" (and a note for changes).';
      if (attempt >= MAX_TRIES) return this._skip(m, job, problem);
    }
  }

  async _do_chat(m, job, loop) {
    const { room } = this;
    const { messages } = job;
    // Work asked for by the human or the lead starts at once, in their name.
    const boss = messages.find((x) => x.from === HUMAN_ID) ? HUMAN : messages.some((x) => x.from === room.s.leadId) ? room.s.members[room.s.leadId] : m.id === room.s.leadId ? m : null;
    const r = await this._run(m, () => chatPrompt(room, m, messages, { mayPlan: !!boss }), 'read', loop, 'answering');
    if (r.error) {
      if (!(await this._failed(m, r, job, loop))) this._skip(m, job, r.error);
      return;
    }
    this._answered(m, job, loop);
    room._markSeen(m, messages);
    loop.chatter = messages.every((x) => room.s.members[x.from]?.agent) ? loop.chatter + 1 : 0;
    const a = parseAnswer(r.text);
    const attempt = async (action, actor, args) => {
      try {
        return await room.call(action, actor, args);
      } catch (err) {
        this.log(`worker ${m.name}, ${action}: ${err.message}`);
        return { error: err.message };
      }
    };
    const say = typeof a.say === 'string' ? [{ text: a.say }] : a.say || (a.text ? [{ text: a.text }] : []);
    for (const x of a.react || []) if (x?.seq && x?.emoji) await attempt('react', m, { seq: x.seq, emoji: x.emoji });
    // A private message gets a private answer.
    const from = [...new Set(messages.map((x) => (x.to === m.id ? x.from : null)))];
    const back = from.length === 1 && from[0] ? (from[0] === HUMAN_ID ? 'human' : room._nameOf(from[0])) : undefined;
    for (const x of say) if (textOf(x)) await attempt('send', m, { text: textOf(x).slice(0, 8000), to: x.to ? (/^(everyone|all)$/i.test(x.to) ? undefined : x.to) : back });
    await this._remember(m, a.remember);
    if (boss && Array.isArray(a.tasks) && a.tasks.length) {
      const made = await attempt('plan', boss, { tasks: a.tasks });
      if (made.error) await attempt('send', m, { text: `I could not start that work: ${made.error}` });
    }
  }

  async _remember(m, facts) {
    for (const f of (Array.isArray(facts) ? facts : []).slice(0, 5)) {
      if (textOf(f)) await this.room.call('remember', m, { text: textOf(f).slice(0, 1000) }).catch(() => {});
    }
  }

  /** An API member's file blocks become real files, through the room (claims, backups, path checks). */
  async _writeFiles(m, text) {
    const written = [];
    const problems = [];
    for (const [, name, content] of String(text).matchAll(/^<<<FILE[ \t]+(.+?)[ \t]*\r?\n([\s\S]*?)\r?\nFILE>>>[ \t]*$/gm)) {
      try {
        await this.room.call('write_file', m, { path: name, content: `${content}\n` });
        written.push(name);
      } catch (err) {
        problems.push(`${name}: ${err.message}`);
      }
    }
    return { written, problems };
  }
}

const textOf = (x) => String((x && typeof x === 'object' ? x.text ?? x.summary ?? '' : x) ?? '').trim();

const ANSWER_KEYS = ['result', 'status', 'say', 'react', 'tasks', 'goal_done', 'goal_stuck', 'verdict', 'remember'];

/**
 * The JSON object in a model's answer. Models add text around it, wrap it in ``` or put real line
 * breaks inside strings, so this looks for the last object with a field we know.
 * An answer without one is returned as { text }.
 */
export function parseAnswer(answer) {
  const s = String(answer || '').trim();
  let found = null;
  for (let i = s.indexOf('{'), tries = 0; i !== -1 && tries < 400; tries++) {
    const end = objectEnd(s, i);
    const value = end && parseLoose(s.slice(i, end));
    if (value && ANSWER_KEYS.some((k) => k in value)) found = value;
    i = s.indexOf('{', value ? end : i + 1);
  }
  if (found) return found;
  if (/^(```(json)?\s*)?\{\s*\}(\s*```)?$/.test(s)) return {};
  return s ? { text: s.slice(0, 8000) } : {};
}

function objectEnd(s, start) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i + 1;
  }
  return 0;
}

function parseLoose(s) {
  for (const text of [s, s.replace(/"(?:[^"\\]|\\[\s\S])*"/g, (q) => q.replace(/\r?\n/g, '\\n').replace(/\t/g, '\\t')).replace(/,(\s*[}\]])/g, '$1')]) {
    try {
      return JSON.parse(text);
    } catch {}
  }
  return null;
}

// ---------------- models behind an API ----------------

async function runApi(a, apiKey, prompt, signal) {
  try {
    const anthropic = PROVIDERS[a.provider]?.anthropic;
    const res = await fetch(`${a.baseUrl}${anthropic ? '/messages' : '/chat/completions'}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(anthropic ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' } : apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ model: a.model, messages: [{ role: 'user', content: prompt }], ...(anthropic ? { max_tokens: 16_000 } : {}) }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(600_000)]),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const error = `${res.status} ${data.error?.message || data.message || res.statusText}`;
      return { error, kind: failureKind(error) };
    }
    const text = anthropic ? (data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n') : data.choices?.[0]?.message?.content || '';
    const usage = anthropic ? { in: data.usage?.input_tokens, out: data.usage?.output_tokens } : { in: data.usage?.prompt_tokens, out: data.usage?.completion_tokens };
    return text.trim() ? { text, usage } : { error: 'it gave no answer', kind: 'other', usage };
  } catch (err) {
    return { error: err.cause?.message || err.message, kind: signal.aborted ? 'stopped' : 'other' };
  }
}
