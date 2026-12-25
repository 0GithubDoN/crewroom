#!/usr/bin/env node
// Visual & DOM regression check for the Crewroom dashboard.
// Runs a throwaway hub (temp CREWROOM_HOME, ephemeral port, never :7777),
// fills demo rooms (empty, 3 and 6 AIs), drives local Chrome/Edge headless over CDP
// (no Playwright/Puppeteer), captures screenshots into a temp folder, and
// fails non-zero if any layout or runtime check fails.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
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

const FAKE_MCP = { command: process.execPath, args: [fileURLToPath(new URL('../test-support/fake-mcp.js', import.meta.url))] };

/** A room in the middle of a goal, with everything the page can show. */
async function seedRoom(hub, folderName, count) {
  const dir = path.join(tmpRoot, folderName);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  const room = hub.openRoom(dir, { name: 'Corner shop' });
  await room.call('update_settings', HUMAN, { readUsage: false });
  if (!count) return hub.links(room).dashboard;
  const now = Date.now();
  const min = 60_000;

  const specs = [
    { name: 'Claude', app: 'Claude Code', model: 'Opus 5.6', avatar: 'capybara', lead: true, act: 'reviewing the cart' },
    { name: 'Codex', app: 'Codex', model: 'GPT-6', avatar: 'gamepad', act: 'editing checkout.js' },
    { name: 'Gemini', app: 'Gemini CLI', model: 'Gemini 4', avatar: 'bat', act: 'editing styles.css' },
    { name: 'OpenCode', app: 'OpenCode', model: 'Qwen 3.5', avatar: 'octopus', act: '', listen: true },
    { name: 'DeepSeek', app: 'API', model: 'R2', avatar: 'toaster', act: 'reading prices.js' },
    { name: 'Perplexity', app: 'API', model: 'Sonar', avatar: 'moth', offline: true },
  ].slice(0, count);
  const members = {};
  for (const sp of specs) {
    const j = await room.call('join', null, { name: sp.name, app: sp.app, model: sp.model, avatar: sp.avatar, lead: !!sp.lead });
    const m = room.memberByToken(j.your_token);
    m.joinedAt = now - 60 * min + specs.indexOf(sp);
    await room.call('update_me', m, { activity: sp.act, context_used_percent: 34, weekly_limit_used_percent: 41 });
    if (sp.offline) m.lastSeen = now - 47 * min;
    else if (sp.listen) m._waiting = 1;
    else m.phase = 'working';
    members[sp.name] = m;
  }
  await room.call('set_goal', HUMAN, { text: 'Customers can put things in a cart and pay for them, on a phone too, and the totals are always right.', check: 'npm test' });
  const lead = members.Claude;
  await room.call('plan', lead, { tasks: [
    { key: 'cart', title: 'Cart that keeps its contents between visits', files: ['src/cart.js'], to: 'Codex', check: 'manual' },
    { key: 'prices', title: 'Prices, tax and discounts as exact cents', files: ['src/prices.js'], to: 'Gemini', details: 'Export total(cart). Never use floating point for money.', done_when: 'Totals match the examples in docs/prices.md', check: 'manual' },
    { key: 'pay', title: 'Checkout page with the test payment provider', files: ['src/checkout.js'], after: ['cart'], to: 'Codex', reviewer: 'Claude' },
    { key: 'phone', title: 'Cart and checkout fit a phone', files: ['src/styles.css'], after: ['prices'], to: 'Gemini' },
    { key: 'mail', title: 'Receipt by email', files: ['src/receipt.js'], after: ['pay'], to: 'Codex' },
    { key: 'tests', title: 'Tests for a whole purchase', files: ['test/purchase.test.js'], after: ['pay', 'prices'], to: 'Claude' },
  ] });
  const task = (title) => Object.values(room.s.tasks).find((t) => t.title.startsWith(title));
  const work = async (title, who, start, end, file) => {
    const t = task(title);
    await room.call('take_task', members[who], { task_id: t.id });
    t.startedAt = now - start * min;
    if (end === undefined) return t;
    fs.writeFileSync(path.join(dir, file), 'export const ready = true;\n'.repeat(12));
    await room.call('finish_task', members[who], { task_id: t.id, result: 'Works, with tests for the edge cases.' });
    t.endedAt = now - end * min;
    return t;
  };
  const cart = await work('Cart that', 'Codex', 27, 16, 'src/cart.js');
  await room.call('review_task', lead, { task_id: cart.id, verdict: 'approve', rating: 5, note: 'Clean and small.' });
  await work('Prices', 'Gemini', 26, 11, 'src/prices.js');
  await work('Checkout', 'Codex', 15);
  await work('Cart and', 'Gemini', 10);
  room.s.goal.ts = now - 29 * min;
  if (count >= 4) {
    await room.call('ask', lead, { to: 'OpenCode', title: 'Photos of the products at 1200 px', files: ['img/a.png'] });
    const photos = await work('Photos', 'OpenCode', 22, 8, 'src/photos.js');
    await room.call('ask', lead, { to: 'DeepSeek', title: 'Look for rounding mistakes in old orders', kind: 'research' });
    await work('Look for', 'DeepSeek', 6);
    photos.reviewer = lead.id;
  }

  // One MCP server everybody uses, and one that waits for the human.
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { 'shop-preview': FAKE_MCP, 'shop-photos': FAKE_MCP } }));
  await room.call('toolbox', HUMAN, { action: 'add', name: 'shop-preview' });
  await room.call('toolbox', members.Gemini, { action: 'add', name: 'shop-photos' });

  const said = await room.call('send', HUMAN, { text: 'Use the test payment provider only. No real cards.' });
  await room.call('react', lead, { seq: said.seq, emoji: '👍' });
  await room.call('send', lead, { to: 'human', text: 'The cart works and the prices are exact. **Codex** is on the checkout, *Gemini* makes it fit a phone.\nRun it yourself with `npm start`.' });
  await room.call('send', members.Codex, { to: 'human', text: 'Should the receipt show the tax for each product, or only the total?' });
  await room.call('remember', lead, { text: 'Money is always whole cents, never floating point.', kind: 'decision' });
  await room.call('run_command', members.Codex, { command: 'npm install --save-dev playwright', wait_seconds: 0 });
  room.projectRoot = '~/projects/corner-shop';
  return hub.links(room).dashboard;
}

const hub = new Hub({ home: tmpHome, port: 0, quiet: true });
await hub.start();

let chrome = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];

try {
  const url0 = await seedRoom(hub, 'demo-0', 0);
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
  /** A tab of its own, so several screens are checked at the same time. */
  const openTab = async () => {
    const target = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' }).then((r) => r.json());
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

    let msgId = 0;
    const pending = new Map();
    const pageErrors = [];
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
    const evalJs = async (expression) => {
      const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result?.value;
    };

    await cdp('Page.enable');
    await cdp('Runtime.enable');
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    return { cdp, evalJs, pageErrors };
  };

  const both = ['light', 'dark'];
  // open: what to click first. chat: the phone's second view.
  const cases = [
    { name: 'empty', url: url0, w: 1400, h: 880, themes: both, calm: true },
    { name: '3ai-2560x1400', url: url3, w: 2560, h: 1400, themes: ['light'] },
    { name: '6ai-1440x900', url: url6, w: 1440, h: 900, themes: both },
    { name: '6ai-1000x760', url: url6, w: 1000, h: 760, themes: ['light'] },
    { name: 'phone', url: url6, w: 390, h: 800, mobile: true, themes: both },
    { name: 'phone-chat', url: url6, w: 390, h: 800, mobile: true, themes: ['light'], open: '[data-view-to=chat]' },
    { name: 'task', url: url6, w: 1440, h: 900, themes: both, open: '.task.done' },
    { name: 'member', url: url6, w: 1440, h: 900, themes: ['light'], open: '.who' },
    { name: 'add', url: url6, w: 1440, h: 900, themes: both, open: '[data-do=addAi]', wait: 2500 },
    { name: 'phone-add', url: url6, w: 390, h: 800, mobile: true, themes: ['light'], open: '[data-do=addAi]', wait: 1200 },
    { name: 'settings', url: url6, w: 1440, h: 900, themes: ['light'], open: '#menu [data-do=settings]' },
    { name: 'files', url: url6, w: 1440, h: 900, themes: ['light'], open: '[data-tab=files]' },
    { name: 'memory', url: url6, w: 1440, h: 900, themes: ['light'], open: '[data-tab=memory]' },
    { name: 'log', url: url6, w: 1440, h: 900, themes: ['light'], open: '[data-tab=log]', wait: 700 },
  ];

  const screen = async ({ cdp, evalJs, pageErrors }, c) => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: c.w, height: c.h, deviceScaleFactor: c.mobile ? 2 : 1, mobile: !!c.mobile });
    pageErrors.length = 0;
    await cdp('Page.navigate', { url: c.url });
    for (let i = 0; i < 40 && !(await evalJs('!!window.document.querySelector("#tabs button")')); i++) await sleep(100);
    await sleep(300); // avatars
    if (c.open) { await evalJs(`document.querySelector(${JSON.stringify(c.open)}).click()`); await sleep(c.wait || 400); }
    for (const theme of c.themes) {
      await evalJs(`document.documentElement.dataset.theme = '${theme}'`);
      await sleep(150);
      const check = await evalJs(`(() => {
        const vw = innerWidth;
        const wide = [];
        const cut = [];
        const low = [];
        const shows = (el) => { const r = el.getBoundingClientRect(); return r.width && r.height && getComputedStyle(el).visibility !== 'hidden' ? r : null; };
        for (const el of document.querySelectorAll('header, .goal, .needs, .sheet, .lane, .board, .chat, .say, dialog[open], .menu')) { const r = shows(el); if (r && (r.right > vw + 1 || r.left < -1)) wide.push(el.className || el.tagName); }
        for (const el of document.querySelectorAll('button')) { const r = shows(el); if (r && !el.closest('.track, .cut, .who, .next') && !el.matches('.cut') && el.scrollWidth > el.clientWidth + 2) cut.push(el.textContent.trim().slice(0, 40)); if (r && !el.textContent.trim() && !el.getAttribute('aria-label') && !el.title) cut.push('button without a name'); }
        // Contrast of text against what is behind it.
        const rgb = (c) => { const x = document.createElement('canvas').getContext('2d', { willReadFrequently: true }); x.fillStyle = c; x.fillRect(0, 0, 1, 1); return [...x.getImageData(0, 0, 1, 1).data]; };
        const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
        const behind = (el) => { for (let e = el; e; e = e.parentElement) { const c = rgb(getComputedStyle(e).backgroundColor); if (c[3] > 250) return c; } return rgb(getComputedStyle(document.body).backgroundColor); };
        const top = document.querySelector('dialog[open]') || document.body;
        for (const el of top.querySelectorAll('*')) {
          if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) || !shows(el) || el.closest('.off, :disabled, script, style, option')) continue;
          const a = lum(rgb(getComputedStyle(el).color)); const b = lum(behind(el));
          const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
          if (ratio < 4.5) low.push(ratio.toFixed(1) + ' ' + el.textContent.trim().slice(0, 30));
        }
        return { vw, scrollW: document.documentElement.scrollWidth, wide, cut, low: [...new Set(low)].slice(0, 8), title: document.title, now: document.querySelector('.bar.on') ? 1 : 0 };
      })()`);
      const shotName = `${c.name}-${theme}.png`;
      // A background tab may never report a picture as decoded: do not wait for that forever.
      await evalJs('Promise.race([Promise.all([...document.images].map((i) => i.decode().catch(() => {}))), new Promise((r) => setTimeout(r, 1500))])');
      const shot = await cdp('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(outDir, shotName), Buffer.from(shot.data, 'base64'));
      const issues = [];
      if (check.scrollW > check.vw + 1) issues.push(`page scrolls sideways: ${check.scrollW} > ${check.vw}`);
      if (check.wide.length) issues.push(`wider than the window: ${check.wide.join(', ')}`);
      if (check.cut.length) issues.push(`cut off or unnamed: ${check.cut.join(', ')}`);
      if (check.low.length) issues.push(`hard to read: ${check.low.join(' / ')}`);
      if (pageErrors.length) issues.push(`console errors: ${pageErrors.join(' | ')}`);
      if (!c.calm && !check.title.startsWith('(!) ')) issues.push('the title does not say that something needs you');
      if (!c.calm && !check.now) issues.push('no task shown as running');
      console.log(`[${issues.length ? 'FAIL' : 'PASS'}] ${shotName}`);
      for (const msg of issues) console.error(`       -> ${msg}`);
      if (issues.length) failures.push(shotName);
    }
  };
  /** Uses an empty room as a person would: add an AI, set a goal, write, change settings, look at a task. */
  const walkthrough = async ({ cdp, evalJs, pageErrors }) => {
    const dir = path.join(tmpRoot, 'walk');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'script.mjs'), `import fs from 'node:fs';
export default async ({ kind, prompt }) => {
  if (kind === 'plan') return /is over/.test(prompt) ? { goal_done: 'Both files are there.' } : { tasks: [{ title: 'Make one', files: ['one.txt'] }, { title: 'Make two', files: ['two.txt'] }] };
  if (kind !== 'task') return { say: [{ text: 'Hello from the crew' }] };
  const n = prompt.match(/Make (one|two)/)[1];
  fs.writeFileSync(n + '.txt', n);
  return { status: 'done', result: 'Made ' + n };
};
`);
    const room = hub.openRoom(dir, { name: 'Walkthrough' });
    const page = (fn, ...args) => evalJs(`(${fn})(...${JSON.stringify(args)})`);
    const click = (sel) => page((s) => { const el = document.querySelector(s); if (!el) throw new Error(`nothing to click at ${s}`); el.click(); }, sel);
    const fill = (sel, value) => page((s, v) => { const el = document.querySelector(s); if (!el) throw new Error(`nothing to fill at ${s}`); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }, sel, value);
    const until = async (what, fn) => { for (let i = 0; i < 150; i++) { if (await fn()) return; await sleep(100); } throw new Error(`waited in vain for: ${what}. On screen: ${await evalJs('[...document.querySelectorAll(".toast, dialog[open]")].map((x) => x.innerText.slice(0, 300)).join(" | ")')}`); };
    const seen = (text) => page((t) => document.body.innerText.includes(t), text);
    const step = async (what, fn) => { await fn(); if (pageErrors.length) throw new Error(`${what}: ${pageErrors.join(' | ')}`); console.log(`[PASS] ${what}`); };
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp('Page.navigate', { url: hub.links(room).dashboard });
    await until('the page', () => evalJs('!!document.querySelector("#sheet button")'));
    await step('add an AI', async () => {
      await click('#sheet [data-do=addAi]');
      await until('the list of AIs', () => evalJs('!!document.querySelector("#dlg input[value=command]")'));
      await click('#dlg input[value=command]');
      await fill('#dlg [name=command]', `node "${fileURLToPath(new URL('../test-support/fake-ai.js', import.meta.url))}"`);
      await fill('#dlg [name=count]', '2');
      await click('#dlg button.main');
      await until('two AIs', () => evalJs('document.querySelectorAll(".lane").length === 2'));
    });
    await step('set a goal and reach it', async () => {
      await fill('#goalForm [name=text]', 'Two files exist');
      await click('#goalForm button.main');
      await until('the goal to be reached', () => seen('Reached, 2 of 2 tasks done'));
    });
    await step('write to the team and get an answer', async () => {
      await fill('#text', 'Hello');
      await click('#say button.main');
      await until('an answer', () => seen('Hello from the crew'));
    });
    await step('open a task, ask for changes, see it redone', async () => {
      await click('.task.done');
      await until('its details', () => evalJs('!!document.querySelector("#panel [data-diff]")'));
      await click('#panel [data-verdict=changes]');
      await fill('#dlg [name=note]', 'Once more, please');
      await click('#dlg button.main');
      await until('the second attempt', () => Object.values(room.s.tasks).some((t) => t.review?.verdict === 'changes' && t.status === 'done'));
      await click('#panel [data-close-panel]');
    });
    await step('give out a task', async () => {
      await click('#menu [data-do=newTask]');
      await fill('#dlg [name=title]', 'Make one again');
      await fill('#dlg [name=to]', '');
      await click('#dlg button.main');
      await until('the task', () => Object.values(room.s.tasks).some((t) => t.title === 'Make one again'));
    });
    await step('save settings', async () => {
      await click('#menu [data-do=settings]');
      await fill('#dlg [name=humanName]', 'Sam');
      await click('#dlg [name=humanAvatar][value=cat]');
      await click('#dlg button.main');
      await until('the name', () => room.s.settings.humanName === 'Sam');
      await until('the picture', () => room.s.settings.humanAvatar === 'cat');
    });
    await step('share an MCP server, allow one an AI asks for, stop sharing', async () => {
      fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { 'walk-one': FAKE_MCP, 'walk-two': FAKE_MCP } }));
      await click('[data-tab=log]');
      await until('the log', () => evalJs('!!document.querySelector("[data-do=shareServer]")'));
      await click('[data-do=shareServer]');
      await until('the servers', () => evalJs('!!document.querySelector("#dlg option[value=walk-one]")'));
      await fill('#dlg [name=name]', 'walk-one');
      await click('#dlg button.main');
      await until('its tools', () => page(() => /walk-one\s+4 tools/.test(document.querySelector('#serverBox').innerText)));
      await room.call('toolbox', Object.values(room.s.members)[0], { action: 'add', name: 'walk-two' });
      await until('the question', () => evalJs('!!document.querySelector("#needs [data-tool-ok=walk-two]")'));
      await click('#needs [data-tool-ok=walk-two]');
      await until('both servers', () => evalJs('document.querySelectorAll("#serverBox [data-tool-del]").length === 2'));
      await click('#serverBox [data-tool-del=walk-one]');
      await click('#dlg button.main');
      await until('one server', () => evalJs('document.querySelectorAll("#serverBox [data-tool-del]").length === 1'));
      if (!await page((p) => document.querySelector('#menu').textContent.includes(`always on port ${p}`), hub.links(room).port)) throw new Error('the menu does not name the port');
      await click('[data-tab=tasks]');
    });
    await step('give an AI another picture', async () => {
      await click('#sheet .who');
      await click('#panel [data-avatar]');
      await click('#dlg [name=avatar][value=cactus]');
      await click('#dlg button.main');
      await until('the new picture', () => Object.values(room.s.members).some((m) => m.avatar === 'cactus'));
      await click('#panel [data-close-panel]');
    });
    await step('pause, resume and remove an AI', async () => {
      await click('.who');
      await click('#panel [data-control=pause]');
      await click('#dlg button.main');
      await until('the pause', () => Object.values(room.s.members).some((m) => m.paused));
      await until('the resume button', () => evalJs('!!document.querySelector("#panel [data-control=resume]")'));
      await click('#panel [data-control=resume]');
      await until('the resume', () => !Object.values(room.s.members).some((m) => m.paused));
      await click('#panel [data-kick]');
      await click('#dlg button.main');
      await until('one AI', () => Object.keys(room.s.members).length === 1);
    });
  };
  const walk = openTab().then(walkthrough).catch((err) => { const last = [...hub.rooms.values()].find((r) => r.s.name === 'Walkthrough')?.s.messages.slice(-4).map((m) => `${m.from}: ${m.text}`).join(" / "); console.error(`[FAIL] walkthrough: ${err.message}. Last messages: ${last}`); failures.push('walkthrough'); });
  await Promise.all([walk, ...Array.from({ length: 4 }, async () => { const page = await openTab(); while (cases.length) await screen(page, cases.shift()); })]);
} finally {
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
