import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, utimesSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { init, withImport, withIgnores, withAgentsPointer, planCopy } from '../src/init.mjs';
import { mergeSettings, diffSettings, parseArgs, fillPlaceholders } from '../src/fsutil.mjs';
import { buildPatch, applyPatch } from '../src/tune.mjs';
import { withHooks, SOLO_HOOKS } from '../src/hooks.mjs';
import { withAttributes, enableTeam } from '../src/team.mjs';
import { lint, xmlProblem } from '../template/.kbsmith/scripts/kb-lint.mjs';
import { sessionLines, stopMessage, userLine } from '../template/.kbsmith/scripts/kb-hook.mjs';
import { loadConfig } from '../template/.kbsmith/scripts/lib.mjs';

const quiet = (fn) => {
  const log = console.log;
  console.log = () => {};
  try { return fn(); } finally { console.log = log; }
};
const fresh = (flags = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'kbsmith-test-'));
  quiet(() => init(dir, flags));
  return dir;
};

test('init installs the KB, hooks and CLAUDE.md import', () => {
  const dir = fresh();
  for (const f of ['kb/AGENTS.md', 'kb/00-INDEX.txt', 'kb/08-user.txt', '.kbsmith/config.json', '.kbsmith/SETUP.md', '.claude/commands/remember.md']) {
    assert.ok(existsSync(join(dir, f)), f);
  }
  assert.ok(!existsSync(join(dir, 'kb/projects')), 'hub-only files are skipped in project mode');
  assert.match(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), /@kb\/AGENTS\.md/);
  const settings = JSON.parse(readFileSync(join(dir, '.claude/settings.json'), 'utf8'));
  assert.equal(settings.hooks.Stop.length, 1);
  assert.doesNotMatch(readFileSync(join(dir, 'kb/04-timeline.txt'), 'utf8'), /\{\{DATE\}\}/);
});

test('init never overwrites and is idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kbsmith-test-'));
  mkdirSync(join(dir, 'kb'));
  writeFileSync(join(dir, 'kb/01-about.txt'), 'MINE');
  writeFileSync(join(dir, 'CLAUDE.md'), '# My project\n');
  quiet(() => init(dir));
  quiet(() => init(dir));
  assert.equal(readFileSync(join(dir, 'kb/01-about.txt'), 'utf8'), 'MINE');
  const claude = readFileSync(join(dir, 'CLAUDE.md'), 'utf8');
  assert.equal(claude.match(/@kb\/AGENTS\.md/g).length, 1);
  assert.ok(claude.startsWith('# My project'));
  const settings = JSON.parse(readFileSync(join(dir, '.claude/settings.json'), 'utf8'));
  assert.equal(settings.hooks.SessionStart.length, 1);
});

test('hub mode copies the project template', () => {
  const dir = fresh({ mode: 'hub' });
  assert.ok(existsSync(join(dir, 'kb/projects/_TEMPLATE.txt')));
  assert.equal(JSON.parse(readFileSync(join(dir, '.kbsmith/config.json'), 'utf8')).mode, 'hub');
});

test('fresh install lints with zero errors', () => {
  const dir = fresh();
  const { errors } = lint(dir, loadConfig(dir));
  assert.deepEqual(errors, []);
});

test('kb-lint catches a secret and a missing index line', () => {
  const dir = fresh();
  writeFileSync(join(dir, 'kb/40-notes.txt'), 'api_key = sk-abcdefghijklmnopqrstuvwxyz123456\n');
  const { errors } = lint(dir, loadConfig(dir));
  assert.ok(errors.some((e) => /looks like it contains/.test(e)), errors.join('\n'));
  assert.ok(errors.some((e) => /40-notes/.test(e)), errors.join('\n'));
});

test('kb-lint checks xml boards: index line and well-formedness', () => {
  const ok = '<?xml version="1.0"?>\n<!-- a & b -->\n<board><task id="T1" status="open" deps="">Fix a &amp; b</task><task id="T2"/></board>\n';
  assert.equal(xmlProblem(ok), null);
  assert.match(xmlProblem('<board><task>a</board>'), /closes/);
  assert.match(xmlProblem('<board><task>a & b</task></board>'), /unescaped/);
  assert.match(xmlProblem('<board></board><board></board>'), /one root/);
  assert.match(xmlProblem('<board><task>1 < 2</task></board>'), /stray/);
  const dir = fresh();
  writeFileSync(join(dir, 'kb/26-board.xml'), '<board><task id="T1">x</board>\n');
  const { errors } = lint(dir, loadConfig(dir));
  assert.ok(errors.some((e) => /26-board\.xml is not listed/.test(e)), errors.join('\n'));
  assert.ok(errors.some((e) => /not well-formed/.test(e)), errors.join('\n'));
});

test('stop hook blocks once when code is newer than the status page', () => {
  const dir = fresh();
  const config = loadConfig(dir);
  const old = new Date(Date.now() - 3600_000);
  utimesSync(join(dir, 'kb/02-status.txt'), old, old);
  writeFileSync(join(dir, 'app.js'), 'console.log(1)\n');
  assert.match(stopMessage(dir, config, { cwd: dir }), /update kb.02-status\.txt/);
  assert.equal(stopMessage(dir, config, { cwd: dir, stop_hook_active: true }), null);
  assert.equal(stopMessage(dir, { ...config, stopHook: 'off' }, { cwd: dir }), null);
});

test('user line asks for the name until it is learned', () => {
  const dir = fresh();
  const config = loadConfig(dir);
  assert.match(userLine(dir, config), /name unknown/);
  const file = join(dir, 'kb/08-user.txt');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/^Name:.*$/m, 'Name: Sam (per user 2026-01-01)'));
  assert.match(userLine(dir, config), /KB USER: Sam/);
  assert.ok(sessionLines(dir, config, dir).some((l) => l.startsWith('KB USER: Sam')));
  assert.equal(userLine(dir, { ...config, team: { enabled: true } }), null);
});

test('settings merge unions arrays and diff lists only changes', () => {
  const merged = mergeSettings({ permissions: { deny: ['a'] }, model: 'x' }, { permissions: { deny: ['a', 'b'] }, _comment: 'drop' });
  assert.deepEqual(merged, { permissions: { deny: ['a', 'b'] }, model: 'x' });
  assert.deepEqual(diffSettings({ permissions: { deny: ['a'] } }, merged), ['+ permissions.deny: "b"', '+ model = "x"']);
});

test('tune profiles: trusted bypasses with a deny list, careful removes the bypass flag', () => {
  const trusted = buildPatch('trusted', [], 'x');
  assert.equal(trusted.permissions.defaultMode, 'bypassPermissions');
  assert.ok(trusted.permissions.deny.includes('Bash(rm -rf *)'));
  const careful = applyPatch({ ...trusted }, buildPatch('careful', [], 'x'), 'careful');
  assert.equal(careful.permissions.defaultMode, 'default');
  assert.equal(careful.skipDangerousModePermissionPrompt, undefined);
  assert.throws(() => buildPatch('yolo', [], 'x'), /unknown profile/);
  assert.equal(buildPatch('balanced', ['subagent-haiku'], 'x').env.CLAUDE_CODE_SUBAGENT_MODEL, 'haiku');
});

test('pure helpers', () => {
  assert.equal(withImport('@kb/AGENTS.md\n'), '@kb/AGENTS.md\n');
  assert.match(withIgnores('node_modules\n', '# c\ninbox/*\nnode_modules\n'), /# kbsmith\ninbox\/\*\n$/);
  assert.deepEqual(planCopy(['kb/a.txt', 'kb/projects/_TEMPLATE.txt', 'gitignore.kbsmith'], 'project'), ['kb/a.txt']);
  const once = withHooks({}, SOLO_HOOKS);
  assert.deepEqual(withHooks(once, SOLO_HOOKS), once);
  assert.equal(withAttributes(withAttributes('')).split('\n').filter(Boolean).length, 3);
  assert.equal(enableTeam({ team: { enabled: false, staleDays: 7 } }, false).team.staleDays, 7);
  assert.deepEqual(parseArgs(['x', '--mode', 'hub', '--yes', '--extras=a,b']), { positional: ['x'], flags: { mode: 'hub', yes: true, extras: 'a,b' } });
  assert.equal(fillPlaceholders('{{A}}-{{A}}', { A: '1' }), '1-1');
});

test('SETUP.md in the template matches the root copy', () => {
  const root = new URL('../SETUP.md', import.meta.url);
  const copy = new URL('../template/.kbsmith/SETUP.md', import.meta.url);
  assert.equal(readFileSync(copy, 'utf8'), readFileSync(root, 'utf8'));
});

test('flag values may contain "=" and a clean git tree after a pull is not stale', async () => {
  assert.deepEqual(parseArgs(['--name=a=b']).flags, { name: 'a=b' });
  const { gitAgrees } = await import('../template/.kbsmith/scripts/kb-hook.mjs');
  const { spawnSync } = await import('node:child_process');
  const dir = fresh();
  const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir });
  writeFileSync(join(dir, 'app.js'), 'x\n');
  g('add', '-A'); g('commit', '-qm', 'init');
  // committed long ago relative to a fresh status page: not stale even though file mtimes are new
  assert.equal(gitAgrees(dir, ['kb'], Date.now() + 60_000), false);
  writeFileSync(join(dir, 'app.js'), 'y\n');
  assert.equal(gitAgrees(dir, ['kb'], Date.now() + 60_000), true); // uncommitted change
});

test('init adds a root AGENTS.md pointer for other coding agents, once', () => {
  const dir = fresh();
  const text = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
  assert.match(text, /kb\/AGENTS\.md/);
  assert.equal(withAgentsPointer(text), text);
  assert.match(withAgentsPointer('# Mine\nkeep me\n'), /^# Mine\nkeep me\n\n## Knowledge base/);
});

test('adopt: existing kb/ keeps its files, skips taken numbers, maps roles', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kbsmith-test-'));
  mkdirSync(join(dir, 'kb'));
  writeFileSync(join(dir, 'kb/00-INDEX.txt'), 'INDEX\n01-about-me.txt\n04-timeline.txt\n');
  writeFileSync(join(dir, 'kb/01-about-me.txt'), 'ME\n');
  writeFileSync(join(dir, 'kb/04-timeline.txt'), 'TL\n');
  writeFileSync(join(dir, 'kb/02-projects.txt'), 'P\n');
  quiet(() => init(dir));
  assert.equal(readFileSync(join(dir, 'kb/00-INDEX.txt'), 'utf8'), 'INDEX\n01-about-me.txt\n04-timeline.txt\n');
  assert.ok(existsSync(join(dir, 'kb/08-user.txt')), 'free slot gets the template file');
  assert.ok(!existsSync(join(dir, 'kb/01-about.txt')), 'number 01 already used');
  assert.ok(existsSync(join(dir, 'kb/AGENTS.md')));
  const config = loadConfig(dir);
  assert.equal(config.adopted, true);
  assert.equal(config.files.timeline, '04-timeline.txt');
  assert.equal(config.files.status, null);
  assert.equal(config.files.user, '08-user.txt');
  // hooks and lint cope with an unmapped role
  assert.equal(stopMessage(dir, config, { cwd: dir }), null);
  assert.ok(Array.isArray(sessionLines(dir, config, dir)));
  const { warnings } = lint(dir, config);
  assert.ok(warnings.some((w) => /files\.status/.test(w)), warnings.join('\n'));
});

test('adopt: a root KB (00-INDEX.txt at the root) stays at the root', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kbsmith-test-'));
  writeFileSync(join(dir, '00-INDEX.txt'), 'INDEX\n');
  writeFileSync(join(dir, '02-status.txt'), 'STATUS\n');
  quiet(() => init(dir));
  assert.ok(!existsSync(join(dir, 'kb')), 'no kb/ folder next to a root KB');
  assert.ok(existsSync(join(dir, 'AGENTS.md')));
  assert.match(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), /@AGENTS\.md/);
  const config = loadConfig(dir);
  assert.equal(config.kbDir, '.');
  assert.equal(config.stopHook, 'off');
  assert.equal(config.files.status, '02-status.txt');
  assert.equal(readFileSync(join(dir, '02-status.txt'), 'utf8'), 'STATUS\n');
  assert.ok(sessionLines(dir, config, dir).length > 0);
});

test('no KB: fresh install is not marked adopted', () => {
  const config = loadConfig(fresh());
  assert.equal(config.adopted, undefined);
  assert.equal(config.kbDir, 'kb');
});

test('hub projects honour config "ignore"; a root KB is never stale against itself', async () => {
  const { projectState } = await import('../template/.kbsmith/scripts/kb-hook.mjs');
  const dir = fresh({ mode: 'hub' });
  mkdirSync(join(dir, 'projects/game/Packages'), { recursive: true });
  writeFileSync(join(dir, 'kb/projects/game.txt'), 'PROJECT: game\n');
  const old = new Date(Date.now() - 3600_000);
  utimesSync(join(dir, 'kb/projects/game.txt'), old, old);
  writeFileSync(join(dir, 'projects/game/Packages/lib.lua'), 'x\n');
  const config = loadConfig(dir);
  assert.equal(projectState(dir, config, 'game').stale, true);
  assert.equal(projectState(dir, { ...config, ignore: ['Packages'] }, 'game').stale, false);

  const rootKb = mkdtempSync(join(tmpdir(), 'kbsmith-test-'));
  writeFileSync(join(rootKb, '00-INDEX.txt'), 'INDEX\n');
  writeFileSync(join(rootKb, '02-status.txt'), 'S\n');
  quiet(() => init(rootKb));
  utimesSync(join(rootKb, '02-status.txt'), old, old);
  writeFileSync(join(rootKb, '05-notes.txt'), 'new\n');
  assert.equal(projectState(rootKb, loadConfig(rootKb), null).stale, false);
});

test('cli: --help, -h and unknown flags print help and install nothing', async () => {
  const { spawnSync } = await import('node:child_process');
  const { readdirSync } = await import('node:fs');
  const bin = join(import.meta.dirname, '..', 'bin', 'kbsmith.mjs');
  const cases = [['init', '--help'], ['init', '-h'], ['init', '--auto-updat'], ['update', '--yess'], ['init', '-x']];
  for (const args of cases) {
    const dir = mkdtempSync(join(tmpdir(), 'kbsmith-cli-'));
    const run = spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: 'utf8' });
    assert.match(run.stdout + run.stderr, /kbsmith: plain-text memory/, args.join(' '));
    assert.deepEqual(readdirSync(dir), [], `${args.join(' ')} must not write files`);
  }
});
