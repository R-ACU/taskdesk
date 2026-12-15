// The code snapshot of a non-Claude task (gitsnap.ts) runs git over the whole checkout before a turn and for a rewind:
// seconds in a big checkout (a large file git has to read, a clean filter). On Taskdesk on one computer the service
// must go on meanwhile (other tasks stream, the app answers). Here a clean filter makes git slow, and a 10 ms timer
// must keep ticking while the rewind of an ACP agent's task previews and restores the code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'td-rewind-snap-')));
const data = path.join(dir, 'data');
const work = path.join(dir, 'work');
for (const d of [data, work]) fs.mkdirSync(d);
process.env.TASKDESK_DATA = data;
process.env.HOME = dir;
process.env.TASKDESK_ACCOUNT_USAGE = 'off';
delete process.env.TASKDESK_MODE;
fs.writeFileSync(path.join(data, 'providers.json'), JSON.stringify([{ id: 'kiro', kind: 'acp', agent: 'kiro', name: 'Kiro', models: [''] }]));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const store = await import('./store.ts');
const { parseSnapshot, snapshotScript } = await import('./gitsnap.ts');
const { rewind, rewindPreview } = await import('./runner.ts');

const git = (...args: string[]) => execFileSync('git', args, { cwd: work, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim();

/** Runs `fn` with a 10 ms timer going: how long it took and the longest the timer had to wait. */
async function ticking<T>(fn: () => Promise<T>): Promise<{ value: T; took: number; stall: number }> {
  let last = Date.now();
  let stall = 0;
  const tick = setInterval(() => {
    const now = Date.now();
    stall = Math.max(stall, now - last);
    last = now;
  }, 10);
  const started = Date.now();
  try {
    const value = await fn();
    const now = Date.now();
    // A stall right up to the end counts too.
    return { value, took: now - started, stall: Math.max(stall, now - last) };
  } finally {
    clearInterval(tick);
  }
}

test('a rewind of a non-Claude task leaves the service free while git reads the checkout', async () => {
  git('init', '-q', '-b', 'main');
  git('config', 'core.autocrlf', 'false');
  // Every `git add` of a changed slow.txt waits a second in its clean filter, as a big file or an LFS filter would.
  git('config', 'filter.slow.clean', 'sleep 1; cat');
  fs.writeFileSync(path.join(work, '.gitattributes'), 'slow.txt filter=slow\n');
  fs.writeFileSync(path.join(work, 'slow.txt'), 'before\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');

  const task = store.createTask({ prompt: 'fix it', cwd: work, model: '', provider: 'kiro' });
  const ev = store.addEvent(task.id, { kind: 'user', text: 'fix it', by: 'person', mode: 'continue' });
  const snapshot = parseSnapshot(execFileSync('bash', ['-c', snapshotScript(work, task.id)], { encoding: 'utf8' }));
  assert.ok(snapshot);
  store.patchEvent(task.id, ev.id, { snapshot });
  // The agent changes the file.
  fs.writeFileSync(path.join(work, 'slow.txt'), 'after\n');

  const preview = await ticking(() => rewindPreview(task.id, ev.id));
  assert.equal(preview.value.files.canRewind, true, preview.value.files.error);
  assert.deepEqual(preview.value.files.filesChanged, ['slow.txt']);
  assert.ok(preview.took >= 900, `git ran the slow filter (${preview.took} ms)`);
  assert.ok(preview.stall < 500, `the service stood still for ${preview.stall} ms during the preview`);

  const restored = await ticking(() => rewind(task.id, ev.id, { code: true, conversation: false }));
  assert.deepEqual(restored.value.files?.filesChanged, ['slow.txt']);
  assert.equal(fs.readFileSync(path.join(work, 'slow.txt'), 'utf8'), 'before\n');
  assert.ok(restored.stall < 500, `the service stood still for ${restored.stall} ms during the restore`);
});
