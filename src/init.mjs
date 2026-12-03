// kbsmith init: copies the KB template into a project without overwriting anything.
// An existing knowledge base is adopted, not duplicated: template files whose number is already
// taken (kb/01-about.txt when kb/01-about-me.txt exists) are skipped, and config "files" records
// which of the user's files play the roles the hooks need. SETUP.md step 0 finishes the mapping.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { TEMPLATE_DIR, listFiles, copyIfMissing, readJsonFile, writeJsonFile, today } from './fsutil.mjs';
import { installHooks, SOLO_HOOKS } from './hooks.mjs';
import { planUpdate, writeInstalled } from './update.mjs';
import { DEFAULT_FILES } from '../template/.kbsmith/scripts/lib.mjs';

const MODES = new Set(['project', 'hub']);
const HUB_ONLY = [/^kb\/projects\//, /^\.kbsmith\/project-template\//];
const HANDLED_SEPARATELY = new Set(['gitignore.kbsmith']);
const KB_FILE = /\.(txt|md|xml)$/;

export function planCopy(files, mode) {
  return files.filter((f) => !HANDLED_SEPARATELY.has(f) && (mode === 'hub' || !HUB_ONLY.some((re) => re.test(f))));
}

const rulesPath = (kbDir) => (kbDir === '.' ? 'AGENTS.md' : `${kbDir}/AGENTS.md`);

// Pure: CLAUDE.md text with the KB import added once.
export function withImport(existing, kbDir = 'kb') {
  const line = `@${rulesPath(kbDir)}`;
  if (existing.includes(line)) return existing;
  const block = `## Knowledge base\nRules, memory and routing for this project: ${line}\n`;
  return existing.trim() ? `${existing.replace(/\s*$/, '')}\n\n${block}` : `${block}`;
}

// Pure: root AGENTS.md (read by Codex, Cursor and other agents) pointing at kb/AGENTS.md.
export function withAgentsPointer(existing) {
  if (existing.includes('kb/AGENTS.md')) return existing;
  const block = '## Knowledge base\nRead `kb/AGENTS.md` and follow it (rules, memory, routing). Start at `kb/00-INDEX.txt`.\n';
  return existing.trim() ? `${existing.replace(/\s*$/, '')}\n\n${block}` : `# Agent instructions\n\n${block}`;
}

// Pure: .gitignore text with the kbsmith lines that are missing.
export function withIgnores(existing, snippet) {
  const have = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const missing = snippet.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#') && !have.has(l.trim()));
  if (!missing.length) return existing;
  const sep = existing && !existing.endsWith('\n') ? '\n' : '';
  return `${existing}${sep}\n# kbsmith\n${missing.join('\n')}\n`;
}

const listDir = (dir) => (existsSync(dir) ? readdirSync(dir) : []);

// Where an existing knowledge base lives: "kb" (kb/ has notes), "." (numbered files at the root,
// e.g. a repo that is only a KB), or null (nothing to adopt; normal fresh install).
export function detectKb(target) {
  if (existsSync(join(target, '.kbsmith', 'config.json'))) return null;
  if (listDir(join(target, 'kb')).some((f) => KB_FILE.test(f))) return 'kb';
  if (existsSync(join(target, '00-INDEX.txt'))) return '.';
  return null;
}

// Pure: template path -> project path. In a root KB, kb/x.txt lands at x.txt.
export const destFor = (file, kbDir) => (kbDir === '.' && file.startsWith('kb/') ? file.slice(3) : file);

// Pure: is the number of this KB file already used by a different existing file? ("01" in 01-about-me.txt)
export function slotTaken(file, existingNames) {
  const m = /^(\d\d)-/.exec(basename(file));
  if (!m) return false;
  return existingNames.some((n) => n !== basename(file) && n.startsWith(`${m[1]}-`));
}

// Pure: config "files" for an adopted KB. A role keeps its default name when that file exists,
// otherwise null (setup step 0 maps it to one of the user's files or creates it in a free slot).
export function roleFiles(existsInKb) {
  return Object.fromEntries(Object.entries(DEFAULT_FILES).map(([role, name]) => [role, existsInKb(name) ? name : null]));
}

function copyTemplate(target, mode, kbDir, values) {
  const report = { created: [], skipped: [], slotTaken: [] };
  const kbAbs = join(target, kbDir || 'kb');
  const before = { kb: listDir(kbAbs), projects: listDir(join(kbAbs, 'projects')) };
  for (const file of planCopy(listFiles(TEMPLATE_DIR), mode)) {
    const dest = destFor(file, kbDir);
    if (kbDir && file.startsWith('kb/')) {
      const names = file.startsWith('kb/projects/') ? before.projects : before.kb;
      if (slotTaken(file, names)) { report.slotTaken.push(dest); continue; }
    }
    report[copyIfMissing(join(TEMPLATE_DIR, file), join(target, dest), values)].push(dest);
  }
  return report;
}

function writeConfig(target, mode, adoptedDir, flags) {
  const configFile = join(target, '.kbsmith', 'config.json');
  const config = readJsonFile(configFile, {});
  const next = { ...config, mode };
  if (flags['auto-update']) next.autoUpdate = true;
  if (adoptedDir) {
    next.adopted = true;
    next.kbDir = adoptedDir;
    next.files = roleFiles((name) => existsSync(join(target, adoptedDir, name)));
    if (adoptedDir === '.') next.stopHook = 'off'; // a repo that is only a KB has no code to fall behind
  }
  writeJsonFile(configFile, next);
  return next;
}

function updateText(file, fn) {
  const before = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const after = fn(before);
  if (after !== before) writeFileSync(file, after);
  return after !== before;
}

export function init(targetArg, flags = {}) {
  const target = resolve(targetArg || process.cwd());
  const mode = flags.mode || 'project';
  if (!MODES.has(mode)) throw new Error(`--mode must be "project" or "hub", got "${mode}"`);
  mkdirSync(target, { recursive: true });

  const adoptedDir = detectKb(target);
  const kbDir = adoptedDir || 'kb';
  const values = { DATE: today(), PROJECT: flags.name || basename(target) };
  const report = copyTemplate(target, mode, adoptedDir, values);
  const freshConfig = report.created.includes('.kbsmith/config.json');
  const config = freshConfig ? writeConfig(target, mode, adoptedDir, flags) : readJsonFile(join(target, '.kbsmith', 'config.json'), {});
  if (mode === 'hub') mkdirSync(join(target, 'projects'), { recursive: true });

  const claudeMd = updateText(join(target, 'CLAUDE.md'), (t) => withImport(t, config.kbDir || kbDir));
  if ((config.kbDir || kbDir) !== '.') updateText(join(target, 'AGENTS.md'), withAgentsPointer);
  updateText(join(target, '.gitignore'), (t) => withIgnores(t, readFileSync(join(TEMPLATE_DIR, 'gitignore.kbsmith'), 'utf8')));

  const hooksChanged = installHooks(target, SOLO_HOOKS);
  // Fresh install only: an older install without installed.json gets its baseline from `kbsmith update`.
  if (freshConfig) writeInstalled(target, planUpdate(target, mode));
  const gitInit = insideGitRepo(target) ? 'existing repo' : gitInitRepo(target);
  printReport(target, mode, report, { claudeMd, hooksChanged, gitInit, adoptedDir, config });
  return 0;
}

function insideGitRepo(target) {
  const r = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: target, encoding: 'utf8', windowsHide: true });
  return r.status === 0 && r.stdout.trim() === 'true';
}

function gitInitRepo(target) {
  const r = spawnSync('git', ['init', '-q'], { cwd: target, encoding: 'utf8' });
  return r.status === 0 ? 'git init' : 'git not found (install git, then run git init)';
}

function printReport(target, mode, report, extra) {
  const log = (s) => console.log(s);
  const few = (list) => `${list.slice(0, 8).join(', ')}${list.length > 8 ? ', ...' : ''}`;
  log(`kbsmith: installed into ${target} (${mode} mode)`);
  log(`  created ${report.created.length} files, kept ${report.skipped.length} existing files untouched`);
  if (report.skipped.length) log(`  kept: ${few(report.skipped)}`);
  if (extra.adoptedDir) {
    log(`  EXISTING KB adopted in ${extra.adoptedDir === '.' ? 'the project root' : `${extra.adoptedDir}/`}: nothing renamed or deleted`);
    if (report.slotTaken.length) log(`  not added (number already used by your files): ${few(report.slotTaken)}`);
    const unmapped = Object.entries(extra.config.files || {}).filter(([, v]) => !v).map(([k]) => k);
    if (unmapped.length) log(`  roles still to map in .kbsmith/config.json "files": ${unmapped.join(', ')} (SETUP.md step 0)`);
  }
  log(`  CLAUDE.md: ${extra.claudeMd ? 'added the KB import' : 'import already present'}`);
  log(`  hooks: ${extra.hooksChanged ? 'added to .claude/settings.json' : 'already present'}`);
  log(`  git: ${extra.gitInit}`);
  log('');
  log('NEXT (for the agent): read .kbsmith/SETUP.md and follow it step by step.');
  log('NEXT (for a human):   open Claude Code here and say "set up kbsmith".');
}
