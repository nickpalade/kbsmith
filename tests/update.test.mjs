import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { init } from '../src/init.mjs';
import { update, decide, planUpdate, buildManifest } from '../src/update.mjs';
import {
  changedFiles, refreshDue, updateLine, sessionUpdate, refresh, readCache,
} from '../template/.kbsmith/scripts/update-check.mjs';
import { loadConfig, normHash } from '../template/.kbsmith/scripts/lib.mjs';

const quiet = (fn) => {
  const log = console.log;
  console.log = () => {};
  try { return fn(); } finally { console.log = log; }
};
const fresh = (flags = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'kbsmith-upd-'));
  quiet(() => init(dir, flags));
  return dir;
};
const HOUR = 3600 * 1000;

test('auto-update is off by default and on with --auto-update', () => {
  assert.equal(loadConfig(fresh()).autoUpdate, false);
  assert.equal(loadConfig(fresh({ 'auto-update': true })).autoUpdate, true);
});

test('normHash ignores line endings', () => {
  assert.equal(normHash('a\r\nb\r\n'), normHash('a\nb\n'));
  assert.notEqual(normHash('a'), normHash('b'));
});

test('decide: user edits are kept, untouched files are replaced, legacy installs update', () => {
  assert.equal(decide({ disk: 'x', template: 'x', base: 'x' }), 'same');
  assert.equal(decide({ disk: null, template: 'n', base: undefined }), 'add');
  assert.equal(decide({ disk: 'o', template: 'n', base: 'o' }), 'replace');
  assert.equal(decide({ disk: 'u', template: 'n', base: 'o' }), 'kept');
  assert.equal(decide({ disk: 'u', template: 'n', base: 'o', force: true }), 'replace');
  assert.equal(decide({ disk: 'u', template: 'n', base: undefined }), 'replace');
  assert.equal(decide({ disk: 'o', template: null, base: 'o' }), 'remove');
  assert.equal(decide({ disk: 'u', template: null, base: 'o' }), 'keep-old');
});

test('fresh install is up to date; an edited command survives update', () => {
  const dir = fresh();
  assert.ok(planUpdate(dir, 'project').every((p) => p.action === 'same'));
  const cmd = join(dir, '.claude/commands/tour.md');
  writeFileSync(cmd, 'my own tour\n');
  const hook = join(dir, '.kbsmith/scripts/kb-hook.mjs');
  const original = readFileSync(hook, 'utf8');
  rmSync(hook);
  quiet(() => update(dir, { yes: true }));
  assert.equal(readFileSync(cmd, 'utf8'), 'my own tour\n');
  assert.equal(readFileSync(hook, 'utf8'), original);
});

test('update is a dry run without --yes and never touches kb/', () => {
  const dir = fresh();
  const status = join(dir, 'kb/02-status.txt');
  writeFileSync(status, 'mine\n');
  const hook = join(dir, '.kbsmith/scripts/kb-hook.mjs');
  rmSync(hook);
  quiet(() => update(dir, {}));
  assert.ok(!existsSync(hook));
  quiet(() => update(dir, { yes: true }));
  assert.ok(existsSync(hook));
  assert.equal(readFileSync(status, 'utf8'), 'mine\n');
});

test('update --auto on|off flips the config only', () => {
  const dir = fresh();
  quiet(() => update(dir, { auto: 'on' }));
  assert.equal(loadConfig(dir).autoUpdate, true);
  quiet(() => update(dir, { auto: 'off' }));
  assert.equal(loadConfig(dir).autoUpdate, false);
});

test('changedFiles: only owned files, hub-only files skipped in project mode', () => {
  const remote = { '.kbsmith/scripts/a.mjs': '2', '.kbsmith/project-template/x': '9', 'kb/00-INDEX.txt': '5', '.claude/commands/c.md': '1' };
  const base = { '.kbsmith/scripts/a.mjs': '1', '.claude/commands/c.md': '1' };
  assert.deepEqual(changedFiles(remote, base, 'project'), ['.kbsmith/scripts/a.mjs']);
  assert.deepEqual(changedFiles(remote, base, 'hub'), ['.kbsmith/project-template/x', '.kbsmith/scripts/a.mjs']);
});

test('refreshDue and updateLine stay silent when off, fresh, empty or skipped', () => {
  const on = { autoUpdate: true, updateEveryHours: 24, updateRepo: 'o/r' };
  assert.equal(refreshDue({ ...on, autoUpdate: false }, {}, 0), false);
  assert.equal(refreshDue(on, {}, 0), true);
  assert.equal(refreshDue(on, { checkedAt: 0 + 1 }, 23 * HOUR), false);
  assert.equal(refreshDue(on, { checkedAt: 1 }, 25 * HOUR), true);
  assert.equal(updateLine(on, { changed: [] , manifestHash: 'h' }), null);
  assert.equal(updateLine(on, { changed: ['a'], manifestHash: 'h', dismissed: 'h' }), null);
  assert.equal(updateLine({ ...on, autoUpdate: false }, { changed: ['a'], manifestHash: 'h' }), null);
  assert.match(updateLine(on, { changed: ['a', 'b', 'c', 'd'], manifestHash: 'h' }), /changes 4 file\(s\) \(a, b, c, \+1 more\)/);
});

test('sessionUpdate never fetches itself and starts one worker per interval', () => {
  const dir = fresh({ 'auto-update': true });
  const config = loadConfig(dir);
  let spawned = 0;
  const spawn = () => { spawned += 1; };
  assert.equal(sessionUpdate(dir, config, 10 * HOUR, spawn), null);
  assert.equal(sessionUpdate(dir, config, 11 * HOUR, spawn), null);
  assert.equal(spawned, 1);
  sessionUpdate(dir, { ...config, autoUpdate: false }, 100 * HOUR, spawn);
  assert.equal(spawned, 1);
});

test('refresh: identical remote finds nothing; a changed script is reported, then skip hides it', async () => {
  const dir = fresh({ 'auto-update': true });
  const config = loadConfig(dir);
  const manifest = buildManifest();
  const fakeFetch = (body) => async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
  assert.deepEqual(await refresh(dir, config, fakeFetch(manifest)), []);
  const changed = { ...manifest, files: { ...manifest.files, '.kbsmith/scripts/kb-hook.mjs': 'new' } };
  assert.deepEqual(await refresh(dir, config, fakeFetch(changed)), ['.kbsmith/scripts/kb-hook.mjs']);
  assert.match(updateLine(config, readCache(dir)), /KB UPDATE/);
  const cache = readCache(dir);
  writeFileSync(join(dir, '.kbsmith/.update-cache.json'), JSON.stringify({ ...cache, dismissed: cache.manifestHash }));
  assert.equal(updateLine(config, readCache(dir)), null);
  await assert.rejects(refresh(dir, config, async () => ({ ok: false, status: 404 })), /HTTP 404/);
});

test('template-manifest.json is current (run npm run manifest after template changes)', () => {
  const committed = JSON.parse(readFileSync(new URL('../template-manifest.json', import.meta.url), 'utf8'));
  assert.deepEqual(committed, buildManifest());
});

test('the update cache is git-ignored', () => {
  const dir = fresh();
  assert.match(readFileSync(join(dir, '.gitignore'), 'utf8'), /\.kbsmith\/\.update-cache\.json/);
});
