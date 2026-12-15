// gitInfo runs for every task opened in the app, each start and stop of the open task's agent and each new task. It
// must not stop the service while git works: a big checkout or files whose times changed take git seconds. Here a
// clean filter makes `git status` slow, and a 10 ms timer must keep ticking meanwhile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'td-gitinfo-')));
const work = path.join(dir, 'work');
fs.mkdirSync(work);
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const { gitInfo } = await import('./routes/system.ts');

const git = (...args: string[]) => execFileSync('git', args, { cwd: work, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim();

test('gitInfo leaves the service free while git status is slow', async () => {
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  // git status re-reads a file whose time changed through its clean filter: a second each time, as a big file would.
  git('config', 'filter.slow.clean', 'sleep 1; cat');
  fs.writeFileSync(path.join(work, '.gitattributes'), 'slow.txt filter=slow\n');
  fs.writeFileSync(path.join(work, 'slow.txt'), 'same\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(work, 'new.txt'), 'x\n');
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(work, 'slow.txt'), later, later);

  let last = Date.now();
  let stall = 0;
  const tick = setInterval(() => {
    const now = Date.now();
    stall = Math.max(stall, now - last);
    last = now;
  }, 10);
  const started = Date.now();
  try {
    const first = gitInfo(work);
    // Who asks while git runs gets one run after it (it sees what changed meanwhile), shared by all of them.
    const second = gitInfo(work);
    assert.notEqual(second, first);
    assert.equal(gitInfo(work), second);
    assert.deepEqual(await first, { branch: 'main', changed: 1, ahead: 0 });
    assert.ok(Date.now() - started >= 900, `git ran the slow filter (${Date.now() - started} ms)`);
    assert.deepEqual(await second, { branch: 'main', changed: 1, ahead: 0 });
    stall = Math.max(stall, Date.now() - last);
    assert.ok(stall < 500, `the service stood still for ${stall} ms`);
  } finally {
    clearInterval(tick);
  }
});

test('gitInfo outside a repository', async () => {
  assert.deepEqual(await gitInfo(dir), { branch: null, changed: 0, ahead: 0 });
});
