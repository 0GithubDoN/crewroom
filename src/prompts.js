// What hub-run workers are told. Every job starts a fresh process with an empty memory, so each
// prompt holds exactly what that job needs and nothing else: that is what keeps it cheap.

import fs from 'node:fs';
import path from 'node:path';
import { formatMessage } from './format.js';
import { savedDiff } from './taskdiff.js';
import { HUMAN_ID, realFiles } from './room.js';

const MAX_DIFF = 40_000;
const MAX_FILES = 60_000;

const JSON_ONLY = 'End your answer with ONE JSON object and nothing after it:';
const TASK_SHAPE = '{"key": "a", "title": "...", "details": "everything the worker needs to know: it only sees this task", "files": ["exact/paths it creates or changes"], "after": ["keys of tasks whose result it cannot do without; usually empty"], "done_when": "...", "check": "a command that proves it, if there is one", "difficulty": "easy|normal|hard", "to": "auto, or a name", "reviewer": "auto (only for risky work)"}';

const cut = (s, n) => (String(s).length > n ? `${String(s).slice(0, n)}\n… (cut)` : String(s));
const list = (items) => items.map((x) => `- ${x}`).join('\n');

/** API members have no tools: their files travel in the prompt and in the answer. */
const FILE_BLOCKS = `You have no tools. To create or change a file, write its COMPLETE new content before the JSON, exactly like this (no \`\`\`):
<<<FILE path/to/file.js
...the whole file...
FILE>>>`;

function intro(room, m) {
  const s = room.s;
  const rules = room._rulesFor(m);
  return [
    `You are "${m.name}", one of several AIs working on the project "${s.name}"${m.agent.cli ? ' in the current folder' : ''}. You were started for one job and nobody can answer questions while you work.`,
    s.brief ? `About the project: ${cut(s.brief, 3000)}` : '',
    rules.length ? `Rules from ${room._nameOf(HUMAN_ID)}:\n${list(rules)}` : '',
    s.settings.knowledge?.length ? `Read first if relevant: ${s.settings.knowledge.map((k) => k.path || k).join(', ')}` : '',
  ].filter(Boolean).join('\n');
}

const HONEST = 'Be strictly honest: never invent files, facts or results. If something does not work or you did not verify it, say so.';

function facts(room, m, query) {
  const { memories } = room._recall(m, query, 6);
  return memories.length ? `Facts the team wrote down (may be out of date):\n${list(memories.map((x) => x.text))}` : '';
}

const hasTools = (m) => m.agent.cli && !m._noTools;

function fileContents(room, files) {
  let left = MAX_FILES;
  const out = [];
  for (const rel of files || []) {
    try {
      const { abs } = room.safePath(rel);
      const text = fs.readFileSync(abs, 'utf8');
      if (text.includes('\0')) continue;
      out.push(`=== ${rel} ===\n${cut(text, Math.max(left, 0))}`);
      left -= text.length;
      if (left <= 0) break;
    } catch {
      out.push(`=== ${rel} (does not exist yet) ===`);
    }
  }
  return out.length ? `Files as they are now:\n${out.join('\n')}` : '';
}

function tree(room) {
  const skip = new Set(['node_modules', 'dist', 'build', 'target', '__pycache__', 'venv']);
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 4 || out.length > 300) return;
    let items = [];
    try { items = fs.readdirSync(path.join(room.projectRoot, dir), { withFileTypes: true }); } catch {}
    for (const it of items) {
      if (it.name.startsWith('.') || skip.has(it.name)) continue;
      const rel = dir ? `${dir}/${it.name}` : it.name;
      if (it.isDirectory()) walk(rel, depth + 1);
      else out.push(rel);
    }
  };
  walk('', 0);
  return `Files in the project: ${out.slice(0, 300).join(', ') || '(none yet)'}`;
}

export function taskPrompt(room, m, t) {
  const canEdit = ['edit', 'full'].includes(m.agent.access);
  const others = Object.entries(room.s.claims).filter(([, c]) => c.memberId !== m.id).map(([f]) => f);
  const deps = (t.after || []).map((id) => room.s.tasks[id]).filter(Boolean);
  const failed = t.checkResult?.status === 'failed' ? t.checkResult : null;
  const back = t.review?.verdict === 'changes' ? t.review : null;
  return [
    intro(room, m),
    `YOUR TASK ${t.id}: ${t.title}${t.details ? `\n${t.details}` : ''}`,
    t.files?.length ? `${['review', 'question', 'research'].includes(t.kind) ? 'Files it is about' : 'Files that are yours to change'}: ${t.files.join(', ')}` : '',
    others.length ? `Other AIs are editing these right now, so leave them alone: ${others.slice(0, 40).join(', ')}` : '',
    t.doneWhen ? `Done when: ${t.doneWhen}` : '',
    t.check && !/^(manual|lead)$/i.test(t.check) ? `When you finish, this check runs by itself and must pass: ${room.s.toolbox?.[t.check]?.command || t.check}` : '',
    deps.length ? `It builds on finished work:\n${list(deps.map((d) => `${d.id} ${d.title}: ${cut(d.result || 'done', 800)}${room.handover(d)}`))}` : '',
    back ? `YOUR EARLIER ATTEMPT WAS SENT BACK. What must change:\n${cut(back.note || 'see the review', 4000)}` : '',
    failed ? `THE CHECK FAILED after your earlier attempt (your changes are still in the files):\n${cut(failed.output || '', 4000)}` : '',
    facts(room, m, `${t.title} ${(t.files || []).join(' ')} ${deps.map((d) => d.title).join(' ')}`),
    m.agent.cli ? '' : fileContents(room, realFiles(t)),
    [
      m.agent.cli ? `Do the whole task now with your own tools, then stop.${canEdit && m.agent.access !== 'full' && !['codex', 'command'].includes(m.agent.cli) ? ' You can read and change files but not run commands, so do not look for a way to: read your work through once more instead.' : ''}` : canEdit ? FILE_BLOCKS : 'You have no tools: answer from what is in this prompt and what you know.',
      'If it cannot be done, say why and use status "blocked". Do not do other work you notice; mention it in the result.',
      m.agent.cli ? 'Do not commit or push, do not start other AIs, and do not use any Crewroom tools or commands.' : '',
      HONEST,
    ].filter(Boolean).join(' '),
    `${JSON_ONLY}\n{"status": "done|blocked", "result": "what you did or found, and how you verified it, in a few sentences", "remember": ["only a fact later tasks need that is not obvious from the files"]}`,
  ].filter(Boolean).join('\n\n');
}

export function planPrompt(room, m, problem) {
  return [
    intro(room, m),
    room.s.goal.brief,
    hasTools(m) ? 'Look at the project first (you can only read now, and only with your own file tools). Do not try to do the work: you cannot change files here. Look at what you need, then answer.' : `${tree(room)}\n\n${fileContents(room, [...new Set(['README.md', 'package.json', ...Object.values(room.s.tasks).filter((t) => t.goal === room.s.goal?.id).flatMap((t) => t.files || [])])])}`,
    room._commandsNote(),
    facts(room, m, room.s.goal?.text || ''),
    'You only plan and judge here; workers do the tasks. Good plans: as few tasks as the work needs (one is fine), no task that only looks, checks or reports (that happens by itself), tasks run at the same time unless "after" makes one wait, no two parallel tasks with the same file, and shared pieces (types, interfaces, names) decided in the details so parallel workers fit together. When checking a round, look at the real files, not only at the reports.',
    HONEST,
    problem ? `Your previous answer could not be used: ${problem}` : '',
    `${JSON_ONLY}\n{"tasks": [${TASK_SHAPE}]}\nor, when the goal is really reached: {"goal_done": "what was reached and how you checked it"}\nor, when only the human can help: {"goal_stuck": "what you need"}`,
  ].filter(Boolean).join('\n\n');
}

export function reviewPrompt(room, m, t, problem) {
  const diff = savedDiff(room.dataDir, t.id);
  return [
    intro(room, m),
    `REVIEW task ${t.id}, done by ${room._nameOf(t.owner)}: ${t.title}${t.details ? `\n${cut(t.details, 6000)}` : ''}${t.doneWhen ? `\nDone when: ${t.doneWhen}` : ''}`,
    `What they reported: ${cut(t.result || '(nothing)', 3000)}`,
    diff ? `The change:\n${cut(diff, MAX_DIFF)}` : `No recorded text change.${t.files?.length ? ` Files: ${t.files.join(', ')}` : ''}`,
    hasTools(m) ? 'Read the files around the change if you need to (you can only read).' : fileContents(room, realFiles(t)),
    `Look for real problems: does it do what was asked, is it correct, does it break something else? Ask for changes only for those, not for taste. ${HONEST}`,
    problem ? `Your previous answer could not be used: ${problem}` : '',
    `${JSON_ONLY}\n{"verdict": "approve|changes", "note": "for changes: exactly what is wrong and what to do", "rating": 1-5}`,
  ].filter(Boolean).join('\n\n');
}

export function chatPrompt(room, m, messages, { mayPlan }) {
  const first = messages[0].seq;
  const earlier = room.s.messages.filter((x) => !x.deleted && x.kind !== 'system' && x.seq < first && (x.to === null || x.to === m.id || x.from === m.id)).slice(-10);
  const show = (x) => formatMessage(room._formatMessage(x, m, { maxChars: 4000 }));
  const open = Object.values(room.s.tasks).filter((t) => !['done', 'cancelled'].includes(t.status)).slice(0, 30);
  return [
    intro(room, m),
    `The human is ${room._nameOf(HUMAN_ID)}. Team: ${room._goalTeam(m.id)}.`,
    room.s.summary?.text ? `Summary so far: ${cut(room.s.summary.text, 3000)}` : '',
    open.length ? `Open tasks:\n${list(open.map((t) => `${t.id} [${t.status}${t.owner ? `, ${room._nameOf(t.owner)}` : ''}] ${t.title}`))}` : '',
    earlier.length ? `Earlier messages:\n${earlier.map((x) => { const f = room._formatMessage(x, m, { maxChars: 600 }); return formatMessage(f); }).join('\n')}` : '',
    `NEW MESSAGES FOR YOU:\n${messages.map(show).join('\n')}`,
    facts(room, m, messages.map((x) => x.text).join(' ').slice(0, 500)),
    hasTools(m) ? 'You can read the project files to answer, but not change anything now.' : tree(room),
    mayPlan ? 'If they ask for work, do not promise it: put it in "tasks" (as few as needed) and workers start on it at once.' : '',
    `Answer briefly and only if a reply helps. React with an emoji instead of writing "ok". Do not agree just to be nice. ${HONEST}`,
    `${JSON_ONLY}\n{"say": [{"text": "...", "to": "name (leave out for everyone)"}], "react": [{"seq": 12, "emoji": "👍"}], "remember": ["a fact the team should keep"]${mayPlan ? `, "tasks": [${TASK_SHAPE}]` : ''}}\nEvery field is optional; {} means nothing to say.`,
  ].filter(Boolean).join('\n\n');
}
