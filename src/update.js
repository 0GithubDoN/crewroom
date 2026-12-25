// `crewroom update`: find the latest version on GitHub and reinstall the same way Crewroom was
// installed (npm global package, or the portable Windows package), then reconnect the apps.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CLI_PATH } from './util.js';

export const REPO = '0GithubDoN/crewroom';
const PACKAGE_URL = `https://raw.githubusercontent.com/${REPO}/main/package.json`;
export const TARBALL = `https://github.com/${REPO}/archive/refs/heads/main.tar.gz`;

/** "1.2.10" > "1.2.9" */
export function newer(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}

export async function latestVersion({ timeoutMs = 8000 } = {}) {
  const res = await fetch(PACKAGE_URL, { signal: AbortSignal.timeout(timeoutMs), headers: { 'cache-control': 'no-cache' } });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return (await res.json()).version;
}

/** How this copy was installed: decides how to update it. */
export function installKind(cliPath = CLI_PATH) {
  const dir = path.dirname(path.dirname(cliPath));
  if (fs.existsSync(path.join(dir, '.git'))) return 'git';
  if (process.platform === 'win32' && /[\\/]Crewroom[\\/]app$/i.test(dir) && fs.existsSync(path.join(path.dirname(dir), 'node.exe'))) return 'portable';
  return 'npm';
}

const run = (cmd, args, opts = {}) => new Promise((resolve, reject) => {
  const child = spawn(cmd, args, { stdio: 'inherit', ...opts, windowsHide: true });
  child.on('error', reject);
  child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited with code ${code}`))));
});

/** Install the latest version over this one. */
export async function install(kind = installKind()) {
  if (kind === 'git') throw new Error('This is a git checkout: update it with "git pull" (and "npm install").');
  if (kind === 'portable') {
    // Download the release zip and run its installer, which replaces %LOCALAPPDATA%\Crewroom.
    const script = [
      "$ErrorActionPreference = 'Stop'",
      `$rel = Invoke-RestMethod 'https://api.github.com/repos/${REPO}/releases/latest'`,
      "$asset = $rel.assets | Where-Object { $_.name -like '*windows-x64.zip' } | Select-Object -First 1",
      "if (-not $asset) { throw 'No Windows package in the latest release.' }",
      "$tmp = Join-Path $env:TEMP ('crewroom-update-' + [guid]::NewGuid())",
      'New-Item -ItemType Directory -Path $tmp | Out-Null',
      '$zip = Join-Path $tmp $asset.name',
      'Invoke-WebRequest $asset.browser_download_url -OutFile $zip',
      'Expand-Archive $zip -DestinationPath $tmp',
      "& (Join-Path $tmp 'Crewroom\\install-portable.ps1')",
    ].join('; ');
    return run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script]);
  }
  // npm 12 refuses URL installs by default (allow-remote=none), so download the tarball
  // ourselves and install the local file, which every npm version allows.
  const file = await downloadTarball();
  try {
    if (process.platform === 'win32') {
      // npm.cmd needs a shell; one quoted command string avoids Node's unescaped-args warning.
      return await run(`npm.cmd install -g "${file}"`, [], { shell: true });
    }
    return await run('npm', ['install', '-g', file]);
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
}

/** Download the release tarball into a fresh temp folder; returns the file path. */
export async function downloadTarball(url = TARBALL, { timeoutMs = 120_000, maxBytes = 50 * 1024 * 1024 } = {}) {
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
  } catch (err) {
    throw new Error(`Could not download the update (${err.message}).`);
  }
  if (!res.ok) throw new Error(`Could not download the update: GitHub answered ${res.status}.`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error('The downloaded update is empty.');
  if (buf.length > maxBytes) throw new Error('The downloaded update is unexpectedly large.');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crewroom-update-'));
  const file = path.join(dir, 'crewroom.tgz');
  fs.writeFileSync(file, buf);
  return file;
}

