// Stands in for an AI command-line app in the tests: reads the prompt on stdin, answers on stdout.
// What it does is decided by <project>/script.mjs, which exports default (prompt, tools) => answer.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
const log = (entry) => fs.appendFileSync('.crewroom/runs.jsonl', `${JSON.stringify(entry)}\n`);
const kind = /You only plan and judge/.test(prompt) ? 'plan' : /^REVIEW task/m.test(prompt) ? 'review' : /^YOUR TASK/m.test(prompt) ? 'task' : 'chat';
const task = prompt.match(/^(?:YOUR TASK|REVIEW task) (T\d+)/m)?.[1];
const start = Date.now();
const { default: script } = await import(pathToFileURL(path.resolve('script.mjs')).href);
const answer = await script({ kind, task, prompt, access: process.env.CREWROOM_ACCESS, runs: fs.existsSync('.crewroom/runs.jsonl') ? fs.readFileSync('.crewroom/runs.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [] });
log({ kind, task, start, end: Date.now(), prompt });
if (answer?.stderr) { console.error(answer.stderr); process.exit(answer.code ?? 1); }
console.log(typeof answer === 'string' ? answer : `Some text first.\n\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``);
