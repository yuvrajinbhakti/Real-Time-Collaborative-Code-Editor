#!/usr/bin/env node
/**
 * Run the server tests, and fail if any of them was skipped.
 *
 *   node scripts/test-no-skips.js
 *
 * A test that needs Postgres or `redis-server` skips itself where there is
 * none, which is right on a laptop and wrong in CI: the workflow provides
 * both, so a skip there means the workflow has stopped providing one, and
 * `node --test` still exits 0. Over forty tests could stop running and the
 * build would stay green. This is the check that they ran.
 *
 * What is run is the `test:server` script from package.json, as it stands,
 * so there is one list of test files and one set of flags. It is run once
 * and reported twice: the usual report to the screen, and the same results
 * as TAP to a file, which is where the count is read from.
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const RUNNER = 'node --test';

const command = require(path.join(ROOT, 'package.json')).scripts['test:server'];
if (!command.startsWith(`${RUNNER} `)) {
  console.error(`test:server no longer starts with "${RUNNER}", so this does not know where its flags go: ${command}`);
  process.exit(2);
}

/** One run of the tests: how it ended, and its results as TAP. */
const attempt = () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'test-no-skips-'));
  const results = path.join(scratch, 'results.tap');
  const reporters = `--test-reporter=spec --test-reporter-destination=stdout --test-reporter=tap --test-reporter-destination="${results}"`;
  // Through a shell, as npm would run it, so the file patterns mean what they mean there.
  const run = spawnSync(`"${process.execPath}" --test ${reporters}${command.slice(RUNNER.length)}`, { cwd: ROOT, shell: true, stdio: 'inherit' });
  const tap = fs.existsSync(results) ? fs.readFileSync(results, 'utf8') : '';
  fs.rmSync(scratch, { recursive: true, force: true });
  return { run, tap };
};

// Node's runner reads each test file's results off that file's own output,
// and on a busy machine it sometimes misreads them and fails the whole file
// with this, whatever the tests in it did. That is the runner losing a
// report, not a test failing, and a deploy now waits on this script: so that
// one failure, and no other, is worth one more run.
const REPORT_LOST = 'Unable to deserialize cloned data';
let { run, tap } = attempt();
if (run.status !== 0 && tap.includes(REPORT_LOST)) {
  console.error(`\nThe runner lost a test file's report ("${REPORT_LOST}"). Running the tests once more.\n`);
  ({ run, tap } = attempt());
}

const count = (what) => Number(tap.match(new RegExp(`^# ${what} (\\d+)$`, 'm'))?.[1] ?? NaN);
const [tests, skipped, todo] = ['tests', 'skipped', 'todo'].map(count);
if (![tests, skipped, todo].every(Number.isInteger) || tests === 0) {
  console.error('\nThe test run left no count to read, so nothing can be said about what was skipped.');
  process.exit(run.status || 2);
}

const notRun = [...tap.matchAll(/^\s*(?:not )?ok \d+ - (.*?) # (SKIP|TODO)\b ?(.*)$/gm)];
if (skipped + todo > 0) {
  console.error(`\n${skipped + todo} of ${tests} tests did not run:`);
  for (const [, name, , why] of notRun) console.error(`  ${name}${why ? ` (${why})` : ''}`);
}
if (run.status !== 0) process.exit(run.status ?? 1);
if (skipped + todo > 0) process.exit(1);
console.log(`\nAll ${tests} tests ran; none was skipped.`);
