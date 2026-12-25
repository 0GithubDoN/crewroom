// Snapshot the task's scope when work starts. Report attributed changes separately
// from other modifications observed in the shared working tree.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { formatPatch, structuredPatch } from 'diff';

const SKIP_DIRS = new Set(['.git', 'node_modules', '.crewroom', 'dist', 'build', '.next', 'out', 'coverage', '__pycache__', '.venv', 'venv', 'target', '.idea', '.vscode']);
const MAX_FILE = 1_000_000;
const MAX_DIFF = 200_000;

const snapDir = (dataDir, taskId) => path.join(dataDir, 'snapshots', taskId);
const scopeFile = (dataDir, taskId) => path.join(dataDir, 'snapshots', `${taskId}.scope.json`);

export function snapshotTask(projectRoot, dataDir, task) {
  const dir = snapDir(dataDir, task.id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const files = projectFiles(projectRoot, task.files || []);
  for (const rel of files) {
    const abs = path.join(projectRoot, rel);
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > MAX_FILE) continue;
      const dest = path.join(dir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(abs, dest);
    } catch {}
  }
  fs.writeFileSync(scopeFile(dataDir, task.id), JSON.stringify(files));
}

function projectFiles(projectRoot, paths, limit = 4000) {
  const files = new Set();
  const walk = (dir, depth) => {
    if (depth > 12 || limit <= 0) return;
    let items;
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const it of items) {
      if (--limit <= 0) return;
      const abs = path.join(dir, it.name);
      if (it.isDirectory()) {
        if (!SKIP_DIRS.has(it.name) && !it.name.startsWith('.')) walk(abs, depth + 1);
      } else if (it.isFile()) {
        files.add(path.relative(projectRoot, abs).split(path.sep).join('/'));
      }
    }
  };
  for (const rel of paths) {
    const abs = path.join(projectRoot, rel);
    try {
      const st = fs.lstatSync(abs);
      if (st.isDirectory()) walk(abs, 0);
      else if (st.isFile()) files.add(rel);
    } catch {}
  }
  return [...files];
}

function modifiedSince(projectRoot, since) {
  return projectFiles(projectRoot, ['.']).filter((rel) => {
    try {
      return fs.statSync(path.join(projectRoot, rel)).mtimeMs > since;
    } catch {
      return false;
    }
  }).slice(0, 200);
}

function gitHead(projectRoot, rel) {
  try {
    return execFileSync('git', ['show', `HEAD:${rel}`], { cwd: projectRoot, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: MAX_FILE * 2, windowsHide: true }).toString('utf8');
  } catch {
    return null;
  }
}

const read = (abs) => {
  try {
    const st = fs.lstatSync(abs);
    if (!st.isFile()) return '';
    return st.size > MAX_FILE ? null : fs.readFileSync(abs, 'utf8');
  } catch {
    return '';
  }
};

const isBinary = (s) => s && s.slice(0, 8000).includes('\u0000');
const inScope = (rel, paths) => paths.some((p) => p === '.' || rel === p || rel.startsWith(`${p}/`));

/**
 * Tracked edits point to the owner's first backup of each file (null means it was created).
 * Exclusions come from other members' claims or recorded edits.
 */
export function diffTask(projectRoot, dataDir, task, { claimedPaths = [], excludedPaths = [], tracked = new Map() } = {}) {
  const dir = snapDir(dataDir, task.id);
  const declared = task.files || [];
  const paths = [...new Set([...declared, ...claimedPaths])];
  let baseline = null;
  try {
    baseline = new Set(JSON.parse(fs.readFileSync(scopeFile(dataDir, task.id), 'utf8')));
  } catch {}
  const recent = new Set(task.startedAt ? modifiedSince(projectRoot, task.startedAt) : []);
  const candidates = new Set([...recent, ...tracked.keys(), ...projectFiles(dir, paths)]);
  if (baseline) {
    for (const rel of baseline) candidates.add(rel);
    for (const rel of projectFiles(projectRoot, paths)) candidates.add(rel);
  }
  const changes = [];
  const alsoChanged = [];
  let diff = '';
  for (const rel of [...candidates].sort()) {
    const scoped = inScope(rel, paths);
    const owned = (scoped || tracked.has(rel)) && !inScope(rel, excludedPaths);
    if (!owned && !scoped) {
      if (recent.has(rel)) alsoChanged.push(rel);
      continue;
    }
    const snap = path.join(dir, rel);
    const backup = tracked.get(rel);
    let before;
    if (fs.existsSync(snap)) before = read(snap);
    else if (backup === null) before = '';
    else if (backup) before = read(backup);
    else if (baseline && inScope(rel, declared)) before = baseline.has(rel) ? null : '';
    else before = gitHead(projectRoot, rel);
    const after = read(path.join(projectRoot, rel));
    if (before === null || after === null) {
      if (recent.has(rel) || tracked.has(rel)) {
        if (owned) changes.push({ file: rel, note: after === null ? 'too large to diff' : 'no earlier copy to compare' });
        else alsoChanged.push(rel);
      }
      continue;
    }
    if (before === after) continue;
    if (isBinary(before) || isBinary(after)) {
      if (owned) changes.push({ file: rel, note: 'binary file changed' });
      else alsoChanged.push(rel);
      continue;
    }
    // Git stores normalized text while a Windows worktree or task snapshot can use CRLF.
    const patch = structuredPatch(`a/${rel}`, `b/${rel}`, before, after, '', '', { context: 3, stripTrailingCr: true });
    if (!patch.hunks.length) continue;
    if (!owned) {
      alsoChanged.push(rel);
      continue;
    }
    let added = 0;
    let removed = 0;
    for (const hunk of patch.hunks) {
      for (const line of hunk.lines) {
        if (line.startsWith('+')) added++;
        else if (line.startsWith('-')) removed++;
      }
    }
    changes.push({ file: rel, added, removed });
    if (diff.length < MAX_DIFF) diff += `${formatPatch(patch).replace(/^=+\n/, '')}\n`;
  }
  if (diff.length > MAX_DIFF) diff = `${diff.slice(0, MAX_DIFF)}\n… (diff cut at ${MAX_DIFF} characters)`;
  if (alsoChanged.length) diff += `${diff ? '\n' : ''}Also changed (not by this task): ${alsoChanged.join(', ')}\n`;
  try {
    fs.mkdirSync(path.join(dataDir, 'snapshots'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'snapshots', `${task.id}.diff`), diff);
  } catch {}
  return { changes, diff, ...(alsoChanged.length ? { alsoChanged } : {}) };
}

export function savedDiff(dataDir, taskId) {
  try {
    return fs.readFileSync(path.join(dataDir, 'snapshots', `${taskId}.diff`), 'utf8');
  } catch {
    return null;
  }
}

const DEFINES = /^\+(?: {0,4}|\t)((?:export |default |public |static |async |pub |abstract |final )*(?:function\*?|class|interface|type|enum|struct|trait|def|fn|func|const|let) +[A-Za-z_$][\w$]*.*)$/;

/**
 * What a following task needs from a finished one without searching the project again: the files that
 * changed and what was newly defined in them, read from the recorded diff.
 */
export function handover(dataDir, t) {
  const files = (t.changes || []).slice(0, 8).map((c) => c.file);
  if (!files.length) return '';
  const lines = (savedDiff(dataDir, t.id) || '').split('\n');
  const before = new Set(lines.filter((l) => l.startsWith('-')).map((l) => l.slice(1).trim()));
  const found = [];
  for (const l of lines) {
    const m = l.match(DEFINES);
    if (!m || before.has(l.slice(1).trim())) continue;
    // Constants only when they are functions or exported: the rest is detail.
    if (/^(const|let) /.test(m[1]) && !/=>|function/.test(m[1])) continue;
    const name = m[1].replace(/\s*(=>.*|\{[^)]*|:)$/, '').replace(/\s*=\s*$/, '').trim().slice(0, 90);
    if (!found.includes(name)) found.push(name);
  }
  return `Changed: ${files.join(', ')}${t.changes.length > 8 ? ` and ${t.changes.length - 8} more` : ''}${found.length ? `. New or changed: ${found.slice(0, 8).join('; ')}${found.length > 8 ? `; ${found.length - 8} more` : ''}` : ''}`;
}
