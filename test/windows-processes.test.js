import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('production child processes hide their Windows console', () => {
  const missing = [];
  let launchCount = 0;
  for (const directory of ['src', 'bin']) {
    const folder = new URL(`../${directory}/`, import.meta.url);
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
      const source = fs.readFileSync(new URL(entry.name, folder), 'utf8');
      if (!source.includes('node:child_process')) continue;
      // Crewroom calls these Node APIs directly, in semicolon-terminated statements.
      for (const launch of source.matchAll(/\b(?:spawn(?:Sync)?|exec(?:File)?(?:Sync)?|fork)\([^;]*;/g)) {
        launchCount++;
        if (/\bwindowsHide:\s*true\b/.test(launch[0])) continue;
        const line = source.slice(0, launch.index).split('\n').length;
        missing.push(`${directory}/${entry.name}:${line}`);
      }
    }
  }
  assert.ok(launchCount > 0, 'check found child process launches');
  assert.deepEqual(missing, [], 'pass windowsHide: true to child process launches');
});
