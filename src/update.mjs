// kbsmith update: bring kbsmith-owned files (scripts, commands, agents, SETUP.md) up to this version.
// Never touches kb/, config values, CLAUDE.md or other hooks. Dry run unless --yes.
// Files the user edited since kbsmith wrote them are kept unless --force.
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { TEMPLATE_DIR, PKG_ROOT, listFiles, readJsonFile, writeJsonFile } from './fsutil.mjs';
import { installHooks, SOLO_HOOKS } from './hooks.mjs';
import { withIgnores } from './init.mjs';
import {
  isOwned, normHash, INSTALLED_FILE, UPDATE_CACHE_FILE,
} from '../template/.kbsmith/scripts/lib.mjs';

const HUB_ONLY = (path) => path.startsWith('.kbsmith/project-template/');
const readText = (file) => readFileSync(file, 'utf8');

export function ownedTemplateFiles(mode) {
  return listFiles(TEMPLATE_DIR).filter((p) => isOwned(p) && (mode === 'hub' || !HUB_ONLY(p)));
}

export function packageVersion() {
  return readJsonFile(join(PKG_ROOT, 'package.json'), {}).version || '0.0.0';
}

// The list the background check downloads: every owned template file and its hash.
export function buildManifest() {
  const files = {};
  for (const path of ownedTemplateFiles('hub')) files[path] = normHash(readText(join(TEMPLATE_DIR, path)));
  return { version: packageVersion(), files };
}

// Pure: one action per file. disk/template/base are hashes (disk null when missing,
// base undefined when this install predates installed.json).
export function decide({ disk, template, base, force }) {
  if (template === null) {
    if (disk === null) return 'gone';
    return base !== undefined && disk === base ? 'remove' : 'keep-old';
  }
  if (disk === template) return 'same';
  if (disk === null) return 'add';
  if (base === undefined || disk === base || force) return 'replace';
  return 'kept';
}

export function planUpdate(target, mode, force = false) {
  const installed = readJsonFile(join(target, INSTALLED_FILE), null);
  const baseline = (installed && installed.files) || {};
  const owned = ownedTemplateFiles(mode);
  const paths = [...new Set([...owned, ...Object.keys(baseline)])].sort();
  return paths.map((path) => {
    const file = join(target, path);
    const disk = existsSync(file) ? normHash(readText(file)) : null;
    const template = owned.includes(path) ? normHash(readText(join(TEMPLATE_DIR, path))) : null;
    const base = installed ? baseline[path] : undefined;
    return { path, action: decide({ disk, template, base, force }), template, base };
  });
}

// What installed.json should say after an update or init: template hashes for files kbsmith wrote,
// the old baseline for files the user kept.
export function nextBaseline(plan) {
  const files = {};
  for (const { path, action, template, base } of plan) {
    if (['same', 'add', 'replace'].includes(action)) files[path] = template;
    else if (action === 'kept' && base) files[path] = base;
  }
  return files;
}

export function writeInstalled(target, plan) {
  writeJsonFile(join(target, INSTALLED_FILE), { version: packageVersion(), files: nextBaseline(plan) });
}

function setAuto(target, value) {
  const file = join(target, '.kbsmith', 'config.json');
  const on = ['on', 'true', '1', 'yes'].includes(String(value).toLowerCase());
  writeJsonFile(file, { ...readJsonFile(file, {}), autoUpdate: on });
  console.log(`kbsmith: autoUpdate ${on ? 'on (checks GitHub in the background, asks before updating)' : 'off'}`);
  return 0;
}

function apply(target, plan) {
  for (const { path, action } of plan) {
    const file = join(target, path);
    if (action === 'add' || action === 'replace') {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, readText(join(TEMPLATE_DIR, path)));
    } else if (action === 'remove') {
      rmSync(file, { force: true });
    }
  }
  installHooks(target, SOLO_HOOKS);
  const gitignore = join(target, '.gitignore');
  const before = existsSync(gitignore) ? readText(gitignore) : '';
  const after = withIgnores(before, readText(join(TEMPLATE_DIR, 'gitignore.kbsmith')));
  if (after !== before) writeFileSync(gitignore, after);
  writeInstalled(target, plan);
  const cacheFile = join(target, UPDATE_CACHE_FILE);
  const cache = readJsonFile(cacheFile, {}) || {};
  writeJsonFile(cacheFile, { ...cache, changed: [] });
}

export function update(targetArg, flags = {}) {
  const target = resolve(targetArg || process.cwd());
  const configFile = join(target, '.kbsmith', 'config.json');
  if (!existsSync(configFile)) {
    console.error('kbsmith update: no .kbsmith/config.json here. Run kbsmith init first.');
    return 1;
  }
  if (flags.auto !== undefined) return setAuto(target, flags.auto);
  const mode = readJsonFile(configFile, {}).mode || 'project';
  const plan = planUpdate(target, mode, Boolean(flags.force));
  const show = (action, label) => plan.filter((p) => p.action === action)
    .forEach((p) => console.log(`  ${label.padEnd(8)} ${p.path}`));
  const work = plan.filter((p) => ['add', 'replace', 'remove'].includes(p.action));
  console.log(`kbsmith update to ${packageVersion()} in ${target}${flags.yes ? '' : ' (dry run)'}`);
  show('add', 'add'); show('replace', 'update'); show('remove', 'remove');
  show('kept', 'kept');
  if (plan.some((p) => p.action === 'kept')) console.log('  ("kept" = you edited it; --force replaces it)');
  if (!work.length) {
    if (flags.yes) apply(target, plan);
    console.log('  nothing to update.');
    return 0;
  }
  if (!flags.yes) {
    console.log(`\n${work.length} file(s) would change. Rerun with --yes to apply (kb/ and your settings are not touched).`);
    return 0;
  }
  apply(target, plan);
  console.log(`\nupdated ${work.length} file(s). Commit: git add .kbsmith .claude .gitignore && git commit -m "chore: kbsmith update"`);
  return 0;
}
