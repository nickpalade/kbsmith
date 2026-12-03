#!/usr/bin/env node
// Opt-in update check for kbsmith (config: "autoUpdate": true). Off by default.
//
//   node .kbsmith/scripts/update-check.mjs refresh   background worker: fetch the file list from GitHub
//   node .kbsmith/scripts/update-check.mjs skip      hide the current update until the next push
//   node .kbsmith/scripts/update-check.mjs status    print what the check knows (for humans)
//
// How it stays out of the way:
// - The SessionStart hook only reads a small local cache (no network, no delay).
// - At most once per updateEveryHours it starts this script detached, in the background. The worker
//   downloads template-manifest.json (a few KB of file hashes) and stores which kbsmith-owned files
//   would change. Nothing is printed and nothing is changed.
// - Only when an update would change files does the next session get one line, telling Claude to ask
//   the user once. The update itself runs only after the user says yes (kbsmith update).

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  findRoot, loadConfig, readJson, isOwned, normHash, INSTALLED_FILE, UPDATE_CACHE_FILE, MANIFEST_NAME,
} from './lib.mjs';

const HUB_ONLY = (path) => path.startsWith('.kbsmith/project-template/');
const FETCH_TIMEOUT_MS = 8000;
const LIST_MAX = 3;

const readJsonFile = (file) => (existsSync(file) ? readJson(readFileSync(file, 'utf8').replace(/^﻿/, ''), null) : null);

function writeJsonFile(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

export const readCache = (root) => readJsonFile(join(root, UPDATE_CACHE_FILE)) || {};
const writeCache = (root, cache) => writeJsonFile(join(root, UPDATE_CACHE_FILE), cache);

// Hashes of the kbsmith files as last installed. Older installs have no installed.json:
// then the files on disk are the baseline.
export function baselineHashes(root, paths) {
  const installed = readJsonFile(join(root, INSTALLED_FILE));
  if (installed && installed.files) return installed.files;
  const out = {};
  for (const path of paths) {
    const file = join(root, path);
    if (existsSync(file)) out[path] = normHash(readFileSync(file, 'utf8'));
  }
  return out;
}

// Pure: owned paths whose remote hash differs from the baseline (new files included).
export function changedFiles(remoteFiles, baseline, mode) {
  return Object.keys(remoteFiles || {})
    .filter((path) => isOwned(path) && (mode === 'hub' || !HUB_ONLY(path)))
    .filter((path) => baseline[path] !== remoteFiles[path])
    .sort();
}

export const manifestUrl = (config) =>
  `https://raw.githubusercontent.com/${config.updateRepo}/${config.updateBranch}/${MANIFEST_NAME}`;

// Pure: is a background check due?
export function refreshDue(config, cache, now) {
  if (!config.autoUpdate) return false;
  const everyMs = Math.max(1, Number(config.updateEveryHours) || 24) * 3600 * 1000;
  return !cache.checkedAt || now - cache.checkedAt >= everyMs;
}

// Pure: the one session line, or null when there is nothing worth asking about.
export function updateLine(config, cache) {
  if (!config.autoUpdate) return null;
  const changed = cache.changed || [];
  if (!changed.length || !cache.manifestHash || cache.dismissed === cache.manifestHash) return null;
  const list = changed.slice(0, LIST_MAX).join(', ') + (changed.length > LIST_MAX ? `, +${changed.length - LIST_MAX} more` : '');
  return `KB UPDATE: a newer kbsmith on GitHub changes ${changed.length} file(s) (${list}). ` +
    'Ask the user once, in one short line, whether to update now. ' +
    'Yes: run `npx -y github:' + config.updateRepo + ' update` (dry run), show the list, then rerun with --yes. ' +
    'No: run `node .kbsmith/scripts/update-check.mjs skip` and do not mention it again.';
}

// Called by the SessionStart hook. Never touches the network itself.
export function sessionUpdate(root, config, now = Date.now(), spawnWorker = startWorker) {
  if (!config.autoUpdate) return null;
  const cache = readCache(root);
  if (refreshDue(config, cache, now)) {
    writeCache(root, { ...cache, checkedAt: now }); // claim the slot first: one worker per interval
    spawnWorker(root);
  }
  return updateLine(config, cache);
}

function startWorker(root) {
  const script = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [script, 'refresh'], {
    cwd: root, detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, CLAUDE_PROJECT_DIR: root },
  });
  child.on('error', () => {});
  child.unref();
}

export async function refresh(root, config, fetchImpl = fetch) {
  const res = await fetchImpl(manifestUrl(config), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  const manifest = readJson(text, null);
  if (!manifest || !manifest.files) throw new Error('manifest has no files');
  const changed = changedFiles(manifest.files, baselineHashes(root, Object.keys(manifest.files)), config.mode);
  const cache = readCache(root);
  writeCache(root, { ...cache, checkedAt: Date.now(), manifestHash: normHash(text), version: manifest.version || null, changed });
  return changed;
}

async function main() {
  const mode = process.argv[2] || 'status';
  const root = findRoot(process.env.CLAUDE_PROJECT_DIR || process.cwd());
  if (!root) return 0;
  const config = loadConfig(root);
  if (mode === 'refresh') {
    try { await refresh(root, config); } catch { /* offline or GitHub down: try again next interval */ }
    return 0;
  }
  const cache = readCache(root);
  if (mode === 'skip') {
    writeCache(root, { ...cache, dismissed: cache.manifestHash || null });
    console.log('kbsmith update hidden until the next change on GitHub.');
    return 0;
  }
  console.log(`autoUpdate: ${config.autoUpdate ? 'on' : 'off'} (every ${config.updateEveryHours}h from ${config.updateRepo}@${config.updateBranch})`);
  console.log(`last check: ${cache.checkedAt ? new Date(cache.checkedAt).toISOString() : 'never'}`);
  console.log(`pending: ${(cache.changed || []).length} file(s)${cache.dismissed && cache.dismissed === cache.manifestHash ? ' (skipped)' : ''}`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().then((code) => { process.exitCode = code; }, () => { process.exitCode = 0; });
}
