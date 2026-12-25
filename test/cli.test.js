import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cli, env, project, fakeUserHome, tmp, CLI } from '../test-support/cli.js';

test('start runs the hub in the background and prints links; agents talk through the CLI', async () => {
  const { stdout } = await cli(['start', '--name', 'Demo', '--json']);
  const links = JSON.parse(stdout);
  assert.match(links.code, /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.match(links.dashboard, /dashboard\?key=/);
  assert.ok(fs.existsSync(path.join(project, '.crewroom', 'room.json')));
  assert.equal(fs.readFileSync(path.join(project, '.crewroom', '.gitignore'), 'utf8').includes('*'), true);

  assert.match((await cli(['join', '--name', 'Claude', '--app', 'Claude Code', '--lead'])).stdout, /Role: lead/);
  await cli(['join', '--name', 'Codex', '--app', 'Codex', '--caps', 'terminal']);
  await cli(['wait', '--as', 'Codex', '--timeout', '0']);
  await cli(['ask', '--as', 'Claude', '--to', 'Codex', '--kind', 'review', 'Review README.md']);
  const w = await cli(['wait', '--as', 'Codex', '--timeout', '3']);
  assert.match(w.stdout, /\[T1 · review for Codex\] Review README.md/);
  assert.match(w.stdout, /--- your new\/changed tasks ---\n  T1 \[review, assigned, NEW\/CHANGED\] from Claude: Review README.md\nnext:/);
  await cli(['done', '--as', 'Codex', 'T1', 'Looks good']);
  const w2 = await cli(['wait', '--as', 'Claude', '--timeout', '3']);
  assert.match(w2.stdout, /\[T1 done\] Review README.md\n\s+Looks good/);

  const dashboard = new URL(links.dashboard);
  const admin = (action, body) => fetch(new URL(`api/${action}`, dashboard), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-key': dashboard.searchParams.get('key') },
    body: JSON.stringify(body),
  });
  assert.equal((await admin('update_settings', { humanName: 'Project Owner' })).status, 200);
  const humanText = `owner message\n${'x'.repeat(150)}\nlast line`;
  const human = await (await admin('send', { text: humanText })).json();
  const plain = await cli(['wait', '--as', 'Codex', '--timeout', '0']);
  assert.match(plain.stdout, new RegExp(`#${human.seq} .*Project Owner: owner message\\n +x{150}\\n +last line`));
  const json = JSON.parse((await cli(['wait', '--as', 'Claude', '--timeout', '0', '--json'])).stdout);
  assert.deepEqual(Object.keys(json.new_messages.find((m) => m.seq === human.seq)), ['seq', 'time', 'from', 'to', 'kind', 'text']);
  assert.equal(json.new_messages.find((m) => m.seq === human.seq).text, humanText);
  assert.ok(!Object.hasOwn(json, 'human_name'));
  const teamText = `team message ${'x'.repeat(150)} last line`;
  const { seq: teamSeq } = JSON.parse((await cli(['say', '--as', 'Codex', '--team', teamText, '--json'])).stdout);
  const teamWait = (await cli(['wait', '--as', 'Claude', '--timeout', '0'])).stdout;
  assert.ok(teamWait.split('\n').find((line) => line.startsWith(`#${teamSeq} `))?.endsWith(`…(crewroom read ${teamSeq})`));
  assert.match((await cli(['read', '--as', 'Claude', String(teamSeq)])).stdout, /last line/);

  // Running from a subfolder finds the room too.
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  const st = await cli(['status', '--as', 'Claude'], { cwd: path.join(project, 'src') });
  assert.equal(JSON.parse(st.stdout).room, 'Demo');
});

test('say --stdin keeps backticks, tabs, quotes, Windows paths and Unicode exactly; statusline prints a short line', async () => {
  const { spawn } = await import('node:child_process');
  await cli(['start', '--json']);
  await cli(['join', '--name', 'Quoter', '--app', 'PowerShell agent']);
  const text = 'Use `ddon_type` and\ttabs, "quotes", C:\\Users\\me\\app.js, ünïcødé ✓\nsecond line';
  await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [CLI, 'say', '--as', 'Quoter', '--stdin'], { cwd: project, env, windowsHide: true });
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
    p.stdin.end(`${text}\n`);
  });
  const hist = await cli(['history', '--as', 'Quoter', '--json']);
  assert.equal(JSON.parse(hist.stdout).messages.at(-1).text, text);

  const bell = await cli(['say', '--as', 'Quoter', 'bad \u0007escape']);
  assert.match(bell.stderr, /crewroom warning: Removed 1 control character/);

  const line = await new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, 'statusline'], { env, windowsHide: true });
    let out = '';
    p.stdout.on('data', (c) => (out += c));
    p.on('exit', () => resolve(out.trim()));
    p.stdin.end(JSON.stringify({ session_id: 'x', model: { display_name: 'Opus' }, context_window: { used_percentage: 12.4 }, rate_limits: { five_hour: { used_percentage: 3 } } }));
  });
  assert.equal(line, 'Opus · ctx 12% · 5h 3%');

  const inv = await cli(['invite', '--name', 'Codex']);
  assert.match(inv.stdout, /Join as: Codex \(a member\)/);
  assert.match(inv.stdout, /Room code: [A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/);
});

test('crewroom asset downloads shared files and refuses overwrite without --force', async () => {
  const links = JSON.parse((await cli(['start', '--json'])).stdout);
  const srcFile = path.join(project, 'sample-asset.txt');
  const payload = 'binary-safe asset content ✓\nline 2\n';
  fs.writeFileSync(srcFile, payload);
  const shared = JSON.parse((await cli(['share', '--as', 'Claude', 'sample-asset.txt', '--json'])).stdout);
  const id = shared.asset.id;

  const dlDir = tmp('crewroom-dl-');
  const defRes = await cli(['asset', id, '--as', 'Codex', '--room', links.code], { cwd: dlDir });
  assert.match(defRes.stdout, /Saved sample-asset\.txt/);
  const defaultOut = path.join(dlDir, 'sample-asset.txt');
  assert.equal(fs.readFileSync(defaultOut, 'utf8'), payload);

  // Refuses overwrite without --force
  await assert.rejects(cli(['asset', id, '--as', 'Codex', '--room', links.code], { cwd: dlDir }), { stderr: /already exists.*--force/i });

  // Allows overwrite with --force and custom --out
  const customOut = path.join(dlDir, 'nested', 'renamed.txt');
  await cli(['asset', id, '--out', customOut, '--as', 'Codex', '--room', links.code]);
  assert.equal(fs.readFileSync(customOut, 'utf8'), payload);
  fs.writeFileSync(defaultOut, 'stale');
  await cli(['asset', id, '--force', '--as', 'Codex', '--room', links.code], { cwd: dlDir });
  assert.equal(fs.readFileSync(defaultOut, 'utf8'), payload);

  await assert.rejects(cli(['asset', 'NO_SUCH_ID', '--as', 'Codex', '--room', links.code], { cwd: dlDir }), { stderr: /No shared file/i });
});

test('connect writes app configs (JSON + TOML), keeps other servers, and disconnect removes them', async () => {
  fs.mkdirSync(path.join(fakeUserHome, '.cursor'), { recursive: true });
  fs.writeFileSync(path.join(fakeUserHome, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
  fs.mkdirSync(path.join(fakeUserHome, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(fakeUserHome, '.codex', 'config.toml'), 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "y"\n');

  const { stdout } = await cli(['connect', 'cursor', 'codex', '--yes']);
  assert.match(stdout, /✓ Cursor/);
  assert.match(stdout, /✓ Codex/);
  const cursor = JSON.parse(fs.readFileSync(path.join(fakeUserHome, '.cursor', 'mcp.json'), 'utf8'));
  assert.equal(cursor.mcpServers.other.command, 'x');
  assert.deepEqual(cursor.mcpServers.crewroom.args.slice(-2), ['mcp', '--lite']);
  const toml = fs.readFileSync(path.join(fakeUserHome, '.codex', 'config.toml'), 'utf8');
  assert.match(toml, /\[mcp_servers\.crewroom\]\ncommand = ".*"\nargs = \[".*crewroom\.js", "mcp", "--lite", "--wait", "1500"\]/);
  assert.match(toml, /tool_timeout_sec = 1800/);
  assert.match(toml, /\[mcp_servers\.other\]/);
  assert.ok(fs.existsSync(path.join(fakeUserHome, '.cursor', 'mcp.json.crewroom-backup')));

  // Running it twice does not duplicate anything.
  await cli(['connect', 'codex', '--yes']);
  assert.equal(fs.readFileSync(path.join(fakeUserHome, '.codex', 'config.toml'), 'utf8').split('[mcp_servers.crewroom]').length, 2);

  // A config we cannot parse is never overwritten.
  fs.mkdirSync(path.join(fakeUserHome, '.codeium', 'windsurf'), { recursive: true });
  fs.writeFileSync(path.join(fakeUserHome, '.codeium', 'windsurf', 'mcp_config.json'), '{ // comment\n}');
  const ws = await cli(['connect', 'windsurf', '--yes']);
  assert.match(ws.stdout, /✗ Windsurf: could not edit/);
  assert.equal(fs.readFileSync(path.join(fakeUserHome, '.codeium', 'windsurf', 'mcp_config.json'), 'utf8'), '{ // comment\n}');

  await cli(['disconnect', 'cursor', 'codex', '--yes']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(fakeUserHome, '.cursor', 'mcp.json'), 'utf8')).mcpServers.crewroom, undefined);
  assert.doesNotMatch(fs.readFileSync(path.join(fakeUserHome, '.codex', 'config.toml'), 'utf8'), /crewroom/);
});
