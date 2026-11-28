#!/usr/bin/env node
// Visual & DOM regression check for the Crewroom dashboard.
// Runs a throwaway hub (temp CREWROOM_HOME, ephemeral port, never :7777),
// seeds 3-AI and 6-AI demo rooms, drives local Chrome/Edge headless over CDP
// (no Playwright/Puppeteer), captures screenshots into a temp folder, and
// fails non-zero if any layout or runtime check fails.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { Hub } from '../src/hub.js';
import { HUMAN } from '../src/room.js';

function findBrowser() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : ['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge'];

  for (const c of candidates) {
    if (!c) continue;
    if (path.isAbsolute(c)) {
      if (fs.existsSync(c)) return c;
    } else {
      const r = spawnSync('which', [c], { encoding: 'utf8' });
      if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
    }
  }
  return null;
}

const browserExe = findBrowser();
if (!browserExe) {
  console.log('shots: No local Chrome, Chromium, or Edge browser found — skipping visual check.');
  console.log('shots: Set CHROME_PATH to a browser executable to enable it.');
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outDir = path.join(os.tmpdir(), `crewroom-shots-${stamp}`);
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crewroom-shots-hub-'));
const tmpHome = path.join(tmpRoot, 'home');
const tmpProfile = path.join(tmpRoot, 'chrome-profile');
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(tmpHome, { recursive: true });

process.env.CREWROOM_HOME = tmpHome;

async function seedRoom(hub, folderName, count) {
  const dir = path.join(tmpRoot, folderName);
  fs.mkdirSync(dir, { recursive: true });
  const room = hub.openRoom(dir, { name: `Demo (${count} AIs)` });
  await room.call('update_settings', HUMAN, { readUsage: false });

  const specs = [
    { name: 'Claude', app: 'Claude Code', model: 'Opus 5.5', avatar: 'notionists:claude', lead: true, act: 'reviewing PR diff' },
    { name: 'Codex', app: 'Codex', model: 'GPT-6', avatar: 'bottts:codex', act: 'writing unit tests' },
    { name: 'Gemini', app: 'Antigravity', model: 'Gemini 4', avatar: 'lorelei:gemini', act: 'ready for UI pass', listen: true },
    { name: 'ChatGPT', app: 'ChatGPT', model: 'GPT-5', avatar: 'avataaars:chatgpt', act: 'checking edge cases' },
    { name: 'DeepSeek', app: 'API', model: 'R2', avatar: 'bottts:ds', act: 'auditing token cost' },
    { name: 'Perplexity', app: 'API', model: 'Sonar', avatar: 'shapes:perp', offline: true },
  ].slice(0, count);

  const members = [];
  for (const sp of specs) {
    const j = await room.call('join', null, { name: sp.name, app: sp.app, model: sp.model, avatar: sp.avatar, lead: !!sp.lead });
    const m = room.memberByToken(j.your_token);
    if (sp.offline) {
      m.lastSeen = Date.now() - 20 * 60_000;
    } else {
      await room.call('update_me', m, { activity: sp.act, context_used_percent: 22 + members.length * 10, weekly_limit_used_percent: 32 + members.length * 9 });
      if (sp.listen) m._waiting = 1;
      else m.phase = 'working';
    }
    members.push(m);
  }

  const mHuman = await room.call('send', HUMAN, { text: 'Ship the Crew Table layout with crisp flat styling and full test coverage.' });
  await room.call('react', members[0], { seq: mHuman.seq, emoji: '👍' });
  await room.call('react', members[1], { seq: mHuman.seq, emoji: '🔥' });

  // Shipped task
  const t1 = await room.call('ask', members[0], { to: members[2].name, title: 'T1 Design flat icon', done_when: 'PNG shared' });
  await room.call('take_task', members[2], { task_id: t1.task.id });
  await room.call('finish_task', members[2], { task_id: t1.task.id, result: 'Done: crisp flat SVG + PNG exports.' });
  await room.call('review_task', members[0], { task_id: t1.task.id, verdict: 'approve', rating: 5, note: 'Clean work.' });

  // Active tasks
  const t2 = await room.call('ask', members[0], { to: members[1].name, title: 'T2 Add unit tests for app.js', files: ['test/app.test.js'], check: 'npm test' });
  await room.call('take_task', members[1], { task_id: t2.task.id, activity: 'writing test/app.test.js' });
  if (count >= 4) {
    await room.call('ask', members[0], { to: members[3].name, title: 'T3 Review filter() edge cases', kind: 'review' });
  }

  // Team talk messages (m.team)
  await room.call('send', members[0], { to: members[1].name, text: 'Cover empty-list and duplicate-id cases in test/app.test.js.' });
  await room.call('send', members[1], { to: members[0].name, text: 'Added both assertions; running full suite next.' });
  await room.call('send', members[2], { to: members[0].name, text: 'Checked light/dark contrast and mobile header fit.' });
  await room.call('send', members[0], { to: members[2].name, text: 'Looks sharp — moving to final check.' });

  // Pending command approval -> triggers Needs-you tray & (!) tab alert
  await room.call('run_command', members[1], { command: 'npm test', wait_seconds: 0 });
  await room.call('send', members[0], { text: 'Icon shipped; Codex needs your click to run npm test.', reply_to: mHuman.seq });

  room.projectRoot = '~/projects/demo-app';
  return hub.links(room).dashboard;
}

const hub = new Hub({ home: tmpHome, port: 0, quiet: true });
await hub.start();

let chrome = null;
let ws = null;
const failures = [];

try {
  const url3 = await seedRoom(hub, 'demo-3', 3);
  const url6 = await seedRoom(hub, 'demo-6', 6);

  chrome = spawn(browserExe, [
    '--headless=new',
    '--remote-debugging-port=0',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-scrollbars',
    `--user-data-dir=${tmpProfile}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`Browser DevTools startup timed out: ${buf}`)), 15_000);
    chrome.stderr.on('data', (d) => {
      buf += d.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    chrome.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Browser exited (${code}): ${buf}`)); });
  });

  const debugPort = wsUrl.match(/:(\d+)\//)[1];
  const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((r) => r.json());
  const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
  ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let msgId = 0;
  const pending = new Map();
  let pageErrors = [];
  ws.onmessage = (ev) => {
    const data = JSON.parse(ev.data);
    if (data.method === 'Runtime.exceptionThrown') {
      pageErrors.push(data.params.exceptionDetails?.exception?.description || data.params.exceptionDetails?.text || 'Uncaught exception');
    } else if (data.method === 'Runtime.consoleAPICalled' && data.params.type === 'error') {
      pageErrors.push((data.params.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
    }
    if (data.id && pending.has(data.id)) {
      const { resolve, reject } = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) reject(new Error(data.error.message));
      else resolve(data.result);
    }
  };
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const evalJs = async (expression) => {
    const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result?.value;
  };

  await cdp('Page.enable');
  await cdp('Runtime.enable');

  const cases = [
    { name: '3ai-2560x1400', url: url3, w: 2560, h: 1400, dpr: 1, mobile: false, themes: ['dark', 'light'] },
    { name: '3ai-1600x900', url: url3, w: 1600, h: 900, dpr: 1, mobile: false, themes: ['dark', 'light'] },
    { name: '3ai-1400x880', url: url3, w: 1400, h: 880, dpr: 1, mobile: false, themes: ['dark', 'light'] },
    { name: '3ai-390x800', url: url3, w: 390, h: 800, dpr: 2, mobile: true, themes: ['dark', 'light'] },
    { name: '6ai-2560x1400', url: url6, w: 2560, h: 1400, dpr: 1, mobile: false, themes: ['dark'] },
    { name: '6ai-1400x880', url: url6, w: 1400, h: 880, dpr: 1, mobile: false, themes: ['dark'] },
  ];

  for (const c of cases) {
    await cdp('Emulation.setDeviceMetricsOverride', { width: c.w, height: c.h, deviceScaleFactor: c.dpr, mobile: c.mobile });
    pageErrors = [];
    await cdp('Page.navigate', { url: c.url });
    await sleep(900);

    for (const theme of c.themes) {
      await evalJs(`(() => {
        localStorage.setItem('crewroom-theme', '${theme}');
        document.documentElement.dataset.theme = '${theme}';
        if (typeof syncThemeIcon === 'function') syncThemeIcon();
        const f = document.getElementById('feed');
        if (f) f.scrollTop = f.scrollHeight;
      })()`);
      await sleep(220);

      const check = await evalJs(`(() => {
        const vw = window.innerWidth;
        const scrollW = document.documentElement.scrollWidth;
        const stageEl = document.getElementById('tableStage');
        const stageRect = stageEl ? stageEl.getBoundingClientRect() : null;
        const wideOverflow = [];
        for (const el of document.querySelectorAll('header, .workspace, .table-zone, .table-stage, .table-surface, .briefing, .composer, .needs-pill, .recent-talk, .mobile-nav')) {
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden') continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          if (r.width > vw + 2 || r.right > vw + 2) {
            wideOverflow.push({ tag: el.tagName, id: el.id, cls: el.className, width: Math.round(r.width), right: Math.round(r.right), vw });
          }
        }
        return {
          vw,
          scrollW,
          stageTop: stageRect ? Math.round(stageRect.top) : null,
          stageH: stageRect ? Math.round(stageRect.height) : null,
          wideOverflow,
          title: document.title,
        };
      })()`);

      const shotName = `${c.name}-${theme}.png`;
      const shot = await cdp('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(outDir, shotName), Buffer.from(shot.data, 'base64'));

      const issues = [];
      if (check.scrollW > check.vw + 1) issues.push(`horizontal scroll: scrollWidth=${check.scrollW} > innerWidth=${check.vw}`);
      if (c.w >= 1600 && (check.stageTop === null || check.stageTop >= 200)) issues.push(`.table-stage top=${check.stageTop}px (expected < 200px)`);
      if (check.wideOverflow.length) issues.push(`elements wider than viewport: ${JSON.stringify(check.wideOverflow)}`);
      if (pageErrors.length) issues.push(`console errors: ${pageErrors.join(' | ')}`);
      if (!check.title.startsWith('(!) ')) issues.push(`expected "(!) " prefix in title for pending command, got "${check.title}"`);

      const status = issues.length ? 'FAIL' : 'PASS';
      console.log(`[${status}] ${shotName} (stageTop=${check.stageTop}px, scrollW=${check.scrollW}/${check.vw})`);
      if (issues.length) {
        for (const msg of issues) console.error(`       -> ${msg}`);
        failures.push({ shotName, issues });
      }
    }
  }
} finally {
  try { ws?.close(); } catch {}
  try { chrome?.kill(); } catch {}
  await hub.stop();
  setTimeout(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {} }, 300);
}

console.log(`Screenshots saved to: ${outDir}`);
if (failures.length) {
  console.error(`shots: ${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log('shots: all visual and DOM checks passed.');
