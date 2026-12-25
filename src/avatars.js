// Crewroom's own avatars: the pictures in public/avatars, one file each, named after what it shows (cactus.webp).

import fs from 'node:fs';
import { createHash } from 'node:crypto';

const DIR = new URL('../public/avatars/', import.meta.url);
const TYPES = { webp: 'image/webp', png: 'image/png', svg: 'image/svg+xml' };
const files = new Map();
try {
  for (const f of fs.readdirSync(DIR).sort()) {
    const m = f.match(/^([a-z][a-z0-9-]*)\.(webp|png|svg)$/);
    if (m) files.set(m[1], { file: new URL(f, DIR), type: TYPES[m[2]] });
  }
} catch {} // no pictures: the dashboard shows initials

export const AVATARS = [...files.keys()];
const cache = new Map();

/** The picture as { type, data }, or null. */
export function avatarFile(name) {
  const f = files.get(name);
  if (!f) return null;
  if (!cache.has(name)) cache.set(name, { type: f.type, data: fs.readFileSync(f.file) });
  return cache.get(name);
}

/** A picture for `seed` that as few as possible of `used` have; the same seed gets the same one while it is free. */
export function pickAvatar(seed, used = []) {
  if (!AVATARS.length) return null;
  const count = (a) => used.filter((u) => u === a).length;
  const least = Math.min(...AVATARS.map(count));
  const free = AVATARS.filter((a) => count(a) === least);
  return free[createHash('sha256').update(String(seed)).digest().readUInt32BE(0) % free.length];
}

/** The name of an existing picture, or an error that lists them. */
export function parseAvatar(input) {
  const name = String(input ?? '').trim().toLowerCase();
  if (!files.has(name)) throw new Error(`No avatar "${name.slice(0, 40)}". Choose one of: ${AVATARS.join(', ')}.`);
  return name;
}
