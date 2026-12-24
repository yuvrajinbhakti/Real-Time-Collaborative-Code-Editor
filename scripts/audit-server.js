#!/usr/bin/env node
/**
 * Known vulnerabilities in what the server runs, and only in that.
 *
 *   node scripts/audit-server.js
 *
 * `npm audit --omit=dev` cannot be the check: react-scripts is a dependency,
 * it brings some 1,600 packages that build the page and never run on the
 * server, and there is always something reported in one of them. A check
 * that is always red is read by nobody.
 *
 * So this asks a narrower question. Which packages do server.js and the
 * files it loads name; which packages do those depend on, as the lockfile
 * resolved them; and does `npm audit` report anything high or critical in
 * that set. Those are the packages a request can reach. Lower severities are
 * printed and do not fail.
 *
 * An advisory with no fixed version to move to cannot be fixed by anybody
 * here, and would otherwise stop every deploy until its maintainers publish
 * one. scripts/audit-accepted.json lists the ones that have been looked at
 * and accepted: each with a reason, and a date after which it fails again.
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { builtinModules } = require('node:module');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const ENTRY = 'server.js';
const FAILS = ['high', 'critical'];

const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8')).packages;
const accepted = JSON.parse(fs.readFileSync(path.join(__dirname, 'audit-accepted.json'), 'utf8'));

/** The packages named by the entry file and by every file of this repository it loads. */
function packagesNamed() {
  const names = new Set();
  const seen = new Set();
  const waiting = [path.join(ROOT, ENTRY)];
  while (waiting.length > 0) {
    const file = waiting.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = fs.readFileSync(file, 'utf8');
    for (const [, asked] of source.matchAll(/(?:require(?:\.resolve)?|import)\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (asked.startsWith('.')) {
        const target = path.resolve(path.dirname(file), asked);
        const found = [target, `${target}.js`, path.join(target, 'index.js')].find((it) => fs.existsSync(it) && fs.statSync(it).isFile());
        // One that is not there loads nothing, so it adds nothing to look at:
        // server.js asks for some of its services inside a try, in case they are not.
        if (found?.endsWith('.js')) waiting.push(found);
      } else if (!asked.startsWith('node:') && !builtinModules.includes(asked)) {
        names.add(asked.split('/').slice(0, asked.startsWith('@') ? 2 : 1).join('/'));
      }
    }
  }
  return names;
}

/** Where the lockfile put `name` for a package installed at `from`: the nearest node_modules, as Node looks. */
function installedAt(from, name) {
  for (let at = from; ; at = at.slice(0, Math.max(at.lastIndexOf('/node_modules/'), 0))) {
    const candidate = `${at ? `${at}/` : ''}node_modules/${name}`;
    if (lock[candidate]) return candidate;
    if (!at) return null;
  }
}

/** Every package those names reach, by where it is installed. */
function reachedFrom(names) {
  const reached = new Set();
  const waiting = [...names].map((name) => {
    const at = installedAt('', name);
    if (!at) throw new Error(`${ENTRY} loads ${name}, which is not in package-lock.json`);
    return at;
  });
  while (waiting.length > 0) {
    const at = waiting.pop();
    if (reached.has(at)) continue;
    reached.add(at);
    const { dependencies, optionalDependencies, peerDependencies } = lock[at];
    for (const name of Object.keys({ ...dependencies, ...optionalDependencies, ...peerDependencies })) {
      const found = installedAt(at, name);
      if (found) waiting.push(found);
    }
  }
  return reached;
}

/** Whether a plain version is in a range written as advisories write them: `>=8.0.0 <8.21.0`, `<0.1.13`. */
function inRange(version, range) {
  const numbers = (text) => text.split('-')[0].split('.').map(Number);
  const compare = (a, b) => [0, 1, 2].map((i) => (numbers(a)[i] || 0) - (numbers(b)[i] || 0)).find(Boolean) ?? 0;
  const holds = { '<': (c) => c < 0, '<=': (c) => c <= 0, '>': (c) => c > 0, '>=': (c) => c >= 0, '=': (c) => c === 0 };
  return range.split('||').some((all) =>
    all.trim().split(/\s+/).every((one) => {
      const [, sign, than] = one.match(/^(<=|>=|<|>|=)?v?(\d.*)$/) ?? [];
      // A range this cannot read is taken to include the version: better a false alarm than a miss.
      return than ? holds[sign ?? '='](compare(version, than)) : true;
    })
  );
}

const reached = reachedFrom(packagesNamed());

const audit = spawnSync('npm', ['audit', '--json'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, shell: process.platform === 'win32' });
let report = null;
try {
  report = JSON.parse(audit.stdout);
} catch {
  // Left null, and said below.
}
if (!report?.vulnerabilities) {
  console.error(`npm audit gave no report to read: ${report?.message ?? report?.error?.summary ?? audit.stderr ?? audit.error?.message}`);
  process.exit(2);
}

const today = new Date().toISOString().slice(0, 10);
const found = [];
for (const { name, nodes, via } of Object.values(report.vulnerabilities)) {
  for (const at of nodes.filter((node) => reached.has(node))) {
    // An entry that is a string names another package this one depends on, which has an entry of its own.
    for (const advisory of via.filter((it) => typeof it === 'object' && inRange(lock[at].version, it.range))) {
      const id = advisory.url.split('/').pop();
      const allowance = accepted.find((it) => it.advisory === id);
      found.push({ ...advisory, id, at, text: `${advisory.severity.padEnd(8)} ${name}@${lock[at].version} (${at})\n         ${advisory.title}\n         ${advisory.url}`, allowance });
    }
  }
}

const serious = found.filter((it) => FAILS.includes(it.severity));
const failing = serious.filter((it) => !it.allowance || it.allowance.until < today);
const allowed = serious.filter((it) => !failing.includes(it));
const minor = found.filter((it) => !FAILS.includes(it.severity));

console.log(`${reached.size} packages are reached from ${ENTRY}, of ${Object.keys(lock).length - 1} installed.`);
if (minor.length > 0) console.log(`\nReported, and not failed on:\n${minor.map((it) => `  ${it.text}`).join('\n')}`);
if (allowed.length > 0) {
  console.log(`\nAccepted until the date given (scripts/audit-accepted.json):\n${allowed.map((it) => `  ${it.text}\n         until ${it.allowance.until}: ${it.allowance.why}`).join('\n')}`);
}
for (const stale of accepted.filter((it) => !found.some((one) => one.id === it.advisory))) {
  console.log(`\n${stale.advisory} is accepted in scripts/audit-accepted.json and is no longer reported: take it out.`);
}
if (failing.length > 0) {
  console.error(`\n${failing.length} high or critical in what the server runs:\n${failing.map((it) => `  ${it.text}${it.allowance ? `\n         accepted only until ${it.allowance.until}` : ''}`).join('\n')}`);
  process.exit(1);
}
console.log('\nNothing high or critical in what the server runs.');
