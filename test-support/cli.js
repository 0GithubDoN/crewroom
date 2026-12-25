// A throwaway Crewroom for one CLI test file: its own home folder, project and hub, so the
// files can run side by side.
import { before, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

export const run = promisify(execFile);
export const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'crewroom.js');
export const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
export const home = tmp('crewroom-h-');
export const fakeUserHome = tmp('crewroom-u-');
export const project = tmp('crewroom-p-');
export const env = { ...process.env, CREWROOM_HOME: home, CREWROOM_PORT: '0', HOME: fakeUserHome, USERPROFILE: fakeUserHome, CREWROOM_NO_UPDATE_CHECK: '1' };
export const cli = (args, opts = {}) => run(process.execPath, [CLI, ...args], { cwd: project, env, ...opts, windowsHide: true });

before(() => fs.writeFileSync(path.join(project, 'README.md'), '# demo\n'));
after(async () => { await cli(['stop', '--all']).catch(() => {}); });
