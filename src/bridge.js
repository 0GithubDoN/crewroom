// `crewroom mcp`: a stdio MCP server that apps launch locally (Claude desktop,
// Codex, Antigravity, Cursor, VS Code, Gemini CLI...). It forwards everything
// to the local hub's /mcp endpoint, starting the hub if needed, and reconnects
// transparently if the hub restarts.

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { ensureHub } from './client.js';
import { homeDir } from './util.js';

const REINIT_ID = '__crewroom_reinit__';
const REJOIN_ID = '__crewroom_rejoin__';
const ROOTS_ID = '__crewroom_roots__';
const CHUNK_SECONDS = Number(process.env.CREWROOM_WAIT_CHUNK) || 270; // env: tests only
const KEEPALIVE_MS = Number(process.env.CREWROOM_KEEPALIVE_MS) || 20_000; // env: tests only
const log = (...a) => process.stderr.write(`[crewroom] ${a.join(' ')}\n`);

export async function runBridge({ home = homeDir(), lite = false, minimal = false, wait } = {}) {
  const query = new URLSearchParams();
  if (minimal) query.set('profile', 'minimal');
  else if (lite) query.set('profile', 'lite');
  if (wait) query.set('wait', String(wait));
  const qs = query.size ? `?${query}` : '';
  const pending = new Map(); // internal request id -> resolve
  const waits = new Map(); // app request id -> AbortController
  const waitRequest = new AsyncLocalStorage();
  // While a wait is open, a small progress signal every 20s tells apps that honour it not to
  // time the call out. It costs no tokens: nothing reaches the model until the wait returns.
  const keepAlive = new Map(); // app request id -> interval
  const startKeepAlive = (msg) => {
    const token = msg.params?._meta?.progressToken;
    if (token === undefined || keepAlive.has(msg.id)) return;
    let n = 0;
    keepAlive.set(msg.id, setInterval(() => {
      stdio.send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: ++n, message: 'waiting for the team' } }).catch(() => {});
    }, KEEPALIVE_MS));
  };
  const stopKeepAlive = (id) => {
    clearInterval(keepAlive.get(id));
    keepAlive.delete(id);
  };
  const stdio = new StdioServerTransport();
  let http = null;
  let initRequest = null;
  let initialized = false;
  let reconnecting = null;
  // chat -> token, remembered from join_room, so a reconnect restores the member identity.
  const tokens = new Map();
  const joinIds = new Map(); // app request id -> chat

  // Which conversation this is, and which project it works in. The hub uses it to put a new chat into
  // its project's room without an invite code, and to tell two chats of one app apart. Apps usually
  // start one bridge per chat; Codex may share one, and names the conversation in every call.
  const bridgeId = randomUUID();
  const chatOf = (msg) => String(msg.params?._meta?.threadId || bridgeId);
  let roots = [];
  let rootsKnown = Promise.resolve();
  let gotRoots = () => {};
  const askRoots = () => {
    if (!initRequest?.params?.capabilities?.roots) return;
    rootsKnown = Promise.race([new Promise((resolve) => { gotRoots = resolve; }), new Promise((resolve) => { setTimeout(resolve, 1500).unref(); })]);
    stdio.send({ jsonrpc: '2.0', id: ROOTS_ID, method: 'roots/list' }).catch(() => {});
  };
  const useRoots = (reply) => {
    roots = (reply.result?.roots || []).flatMap((r) => {
      try { return [fileURLToPath(r.uri)]; } catch { return []; }
    });
    gotRoots();
  };
  const tag = (msg, extra) => ({
    ...msg,
    params: { ...msg.params, _meta: { ...msg.params?._meta, 'crewroom/chat': chatOf(msg), 'crewroom/folders': [...new Set([process.env.CLAUDE_PROJECT_DIR, ...roots, process.cwd()].filter(Boolean))], ...extra } },
  });

  const connect = async () => {
    const info = await ensureHub({ home });
    const t = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${info.port}/mcp${qs}`), {
      async fetch(url, init) {
        const waitSignal = waitRequest.getStore();
        if (!waitSignal) return fetch(url, init);
        const signals = [waitSignal, init?.signal].filter(Boolean);
        const controller = new AbortController();
        const abort = () => controller.abort();
        for (const signal of signals) signal.addEventListener('abort', abort, { once: true });
        if (signals.some((signal) => signal.aborted)) abort();
        try {
          return await fetch(url, { ...init, signal: controller.signal });
        } finally {
          for (const signal of signals) signal.removeEventListener('abort', abort);
        }
      },
    });
    t.onmessage = (m) => {
      if (m.id === REINIT_ID || String(m.id).startsWith(REJOIN_ID)) return;
      if (pending.has(m.id)) {
        pending.get(m.id)(m);
        return;
      }
      if (typeof m.id === 'string' && m.id.startsWith('__crewroom_wait_')) return;
      if (joinIds.has(m.id)) {
        const chat = joinIds.get(m.id);
        joinIds.delete(m.id);
        try {
          const token = JSON.parse(m.result?.content?.[0]?.text || '{}').your_token;
          if (token) tokens.set(chat, token);
        } catch {}
      }
      stdio.send(m).catch(() => {});
    };
    t.onerror = (err) => {
      if (!waitRequest.getStore()?.aborted) log('connection:', err.message);
    };
    await t.start();
    return t;
  };

  const reconnect = () => {
    reconnecting ||= waitRequest.exit(async () => {
      log('hub connection lost, reconnecting...');
      await http?.close().catch(() => {});
      http = await connect();
      if (initRequest) await http.send({ ...initRequest, id: REINIT_ID });
      if (initialized) await http.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      for (const [chat, token] of tokens) {
        await http.send(tag({ jsonrpc: '2.0', id: `${REJOIN_ID}${chat}`, method: 'tools/call', params: { name: 'join_room', arguments: { token, name: 'rejoin' } } }, { 'crewroom/chat': chat, 'crewroom/rejoin': true }));
      }
    }).finally(() => { reconnecting = null; });
    return reconnecting;
  };

  const send = async (msg, signal) => {
    try {
      if (reconnecting) await reconnecting;
      signal.throwIfAborted();
      await http.send(msg);
    } catch (err) {
      if (signal.aborted) throw err;
      await reconnect();
      signal.throwIfAborted();
      await http.send(msg);
    }
  };
  const request = (msg, signal) => new Promise((resolve, reject) => {
    const finish = (settle, value) => {
      if (!pending.delete(msg.id)) return;
      signal.removeEventListener('abort', cancel);
      settle(value);
    };
    const cancel = () => finish(reject, signal.reason);
    pending.set(msg.id, (reply) => finish(resolve, reply));
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) {
      cancel();
      return;
    }
    waitRequest.run(signal, () => send(msg, signal)).catch((err) => finish(reject, err));
  });

  // Keep waits within the hub's HTTP limit without waking the app between empty chunks.
  const waitForApp = async (msg, seconds) => {
    const chunked = seconds > CHUNK_SECONDS;
    const deadline = Date.now() + Math.min(seconds, 3600) * 1000;
    const controller = new AbortController();
    waits.set(msg.id, controller);
    startKeepAlive(msg);
    try {
      for (let n = 0; ; n++) {
        const chunk = Math.max(1, Math.min(Math.ceil((deadline - Date.now()) / 1000), CHUNK_SECONDS));
        const params = chunked
          ? { ...msg.params, arguments: { ...msg.params.arguments, timeout_seconds: chunk } }
          : msg.params;
        const id = `__crewroom_wait_${msg.id}_${n}`;
        const reply = await request({ ...msg, id, params }, controller.signal);
        if (controller.signal.aborted) return;
        const text = reply.result?.content?.[0]?.text || '';
        if (!chunked || reply.error || reply.result?.isError || !text.startsWith('nothing new') || deadline - Date.now() < 500) {
          await stdio.send({ ...reply, id: msg.id });
          return;
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) throw err;
    } finally {
      waits.delete(msg.id);
      stopKeepAlive(msg.id);
    }
  };

  const forward = async (msg) => {
    if (msg.method === 'notifications/cancelled') {
      const controller = waits.get(msg.params?.requestId);
      if (controller) {
        controller.abort();
        stopKeepAlive(msg.params.requestId);
        return;
      }
    }
    if (msg.id === ROOTS_ID && !msg.method) return useRoots(msg);
    if (msg.method === 'notifications/roots/list_changed') return askRoots();
    if (msg.method === 'tools/call') {
      if (msg.params?.name === 'join_room') await rootsKnown;
      msg = tag(msg);
    }
    if (msg.method === 'tools/call' && msg.params?.name === 'wait_for_updates') {
      const seconds = Number(msg.params.arguments?.timeout_seconds ?? wait ?? 45);
      return waitForApp(msg, seconds);
    }
    if (isInitializeRequest(msg)) initRequest = msg;
    if (msg.method === 'tools/call' && msg.params?.name === 'join_room') joinIds.set(msg.id, msg.params._meta['crewroom/chat']);
    if (msg.method === 'notifications/initialized') {
      initialized = true;
      askRoots();
    }
    try {
      if (reconnecting) await reconnecting;
      await http.send(msg);
    } catch (err) {
      if (msg === initRequest) throw err;
      await reconnect();
      await http.send(msg);
    }
  };

  http = await connect();
  stdio.onmessage = (msg) => {
    forward(msg).catch((err) => {
      log('request failed:', err.message);
      if (msg.id !== undefined) {
        stdio.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: `Crewroom hub unreachable: ${err.message}` } }).catch(() => {});
      }
    });
  };
  // Say goodbye, so the hub knows at once that this chat is gone and a new one may take its place.
  let quitting = false;
  const quit = async () => {
    if (quitting) return;
    quitting = true;
    await Promise.race([http?.terminateSession?.().catch(() => {}), new Promise((resolve) => { setTimeout(resolve, 800); })]);
    process.exit(0);
  };
  stdio.onclose = quit;
  process.stdin.on('end', quit);
  await stdio.start();
}
