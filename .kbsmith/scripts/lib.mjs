// Shared helpers for the kbsmith hook scripts. Node built-ins only, Windows + macOS + Linux.
// A hook must never break a session: every caller wraps its work in try/catch and exits 0.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const CONFIG_FILE = join('.kbsmith', 'config.json');

export const DEFAULT_CONFIG = Object.freeze({
  version: 1,
  mode: 'project', // "project" = one repo with its own kb/; "hub" = kb/ + projects/<name>/
  kbDir: 'kb',
  stopHook: 'block-once', // "block-once" | "remind" | "off"
  retryGuard: true,
  team: { enabled: false },
  ignore: [],
  autoUpdate: false, // opt-in: check GitHub for a newer kbsmith in the background, ask before updating
  updateEveryHours: 24,
  updateRepo: 'nickpalade/kbsmith',
  updateBranch: 'main',
});

// Files kbsmith owns and may replace on `kbsmith update` (paths relative to the project root).
// Everything else (kb/, config.json, CLAUDE.md, settings.json) belongs to the user.
export const OWNED_PREFIXES = Object.freeze([
  '.kbsmith/scripts/', '.kbsmith/SETUP.md', '.kbsmith/project-template/', '.claude/commands/', '.claude/agents/',
]);
export const isOwned = (path) => OWNED_PREFIXES.some((p) => path === p || (p.endsWith('/') && path.startsWith(p)));
export const MANIFEST_NAME = 'template-manifest.json'; // in the kbsmith repo root
export const INSTALLED_FILE = join('.kbsmith', 'installed.json'); // committed: hashes kbsmith last wrote
export const UPDATE_CACHE_FILE = join('.kbsmith', '.update-cache.json'); // git-ignored: last check

// Content hash that ignores line endings, so a CRLF checkout matches the LF original.
export function normHash(text) {
  return createHash('sha256').update(String(text).replace(/\r\n/g, '\n')).digest('hex').slice(0, 16);
}

export const IGNORED_DIRS = new Set([
  '.git', '.kbsmith', '.claude', 'people', 'node_modules', '.venv', 'venv', 'env', '__pycache__',
  '.pytest_cache', '.mypy_cache', '.ruff_cache', '.ipynb_checkpoints', '.tox', 'dist', 'build',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', 'cache', 'out', 'target', 'coverage',
  'test-results', 'playwright-report', 'worktrees', '.idea', '.vscode', 'vendor', 'Pods',
  'DerivedData', '.gradle', 'inbox',
]);

export const IGNORED_FILES = new Set([
  'settings.local.json', 'sourcemap.json', '.DS_Store', 'Thumbs.db', 'desktop.ini',
]);

export const MAX_FILES = 20000;
export const GRACE_MS = 2000; // a status page written in the same second as the last edit counts as fresh

// Git Bash / MSYS hand out "/c/Users/..."; Node on Windows needs "C:/Users/...".
export function toNativePath(dir) {
  const msys = /^\/([a-zA-Z])(\/|$)(.*)$/.exec(dir || '');
  return process.platform === 'win32' && msys ? `${msys[1].toUpperCase()}:/${msys[3]}` : dir;
}

// Walk up from `start` until a folder holding .kbsmith/config.json is found.
export function findRoot(start) {
  let dir = resolve(toNativePath(start || process.cwd()));
  for (;;) {
    if (existsSync(join(dir, CONFIG_FILE))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function readJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

// The KB files the hooks rely on, by role. An adopted KB (one that existed before kbsmith) maps
// them to its own names in config "files"; null = not chosen yet (setup step 0 picks one).
export const DEFAULT_FILES = Object.freeze({
  status: '02-status.txt',
  user: '08-user.txt',
  lessons: '25-mistakes-and-lessons.txt',
  timeline: '04-timeline.txt',
});

export function loadConfig(root) {
  const raw = readJson(readFileSync(join(root, CONFIG_FILE), 'utf8').replace(/^﻿/, ''), {});
  return { ...DEFAULT_CONFIG, ...raw, files: { ...DEFAULT_FILES, ...(raw.files || {}) } };
}

// Path of a role file relative to the root ("kb/02-status.txt"), or null when unmapped.
export function kbRel(config, role) {
  const name = config.files && config.files[role];
  if (!name) return null;
  return config.kbDir === '.' ? name : `${config.kbDir}/${name}`;
}

export function readStdin() {
  try {
    return readJson(readFileSync(0, 'utf8') || '{}', {});
  } catch {
    return {};
  }
}

// Newest modification time below `dir`, skipping build output, dependencies and the KB itself.
export function newestMtime(dir, extraIgnored = []) {
  const skip = new Set([...IGNORED_DIRS, ...extraIgnored]);
  let newest = { time: 0, file: null };
  let seen = 0;
  const stack = [dir];
  while (stack.length && seen < MAX_FILES) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) stack.push(full);
        continue;
      }
      if (IGNORED_FILES.has(entry.name)) continue;
      seen += 1;
      try {
        const time = statSync(full).mtimeMs;
        if (time > newest.time) newest = { time, file: full };
      } catch {
        // file vanished mid-walk; ignore
      }
    }
  }
  return newest;
}

export function mtimeOf(file) {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

export const fmt = (ms) => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : 'never');

export const today = () => new Date().toISOString().slice(0, 10);
