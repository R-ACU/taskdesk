// The output of a child process kept up to a cap. Commands that run as a person (`bash -l` through the run-as
// wrapper) print what that person's login profile and programs print; without a cap one endless print fills the
// service's memory for everyone. Past the cap the child is ended with SIGKILL and nothing more is kept.

import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

export type CappedOutput = {
  /** What came in, at most `cap` bytes (as text). */
  readonly text: string;
  /** True once the child printed more than the cap (it was then killed). */
  readonly over: boolean;
};

type Killable = { kill(signal?: NodeJS.Signals | number): boolean };
type Source = { on(event: 'data', listener: (d: Buffer | string) => void): unknown } | null | undefined;

/** Collects the given streams of `child` into one text of at most `cap` bytes; SIGKILLs the child past it. */
export function capOutput(child: Killable, streams: Source[], cap: number): CappedOutput {
  let text = '';
  let bytes = 0;
  let over = false;
  // One decoder per stream: a pipe can split a letter (an umlaut, a dash, an emoji) between two chunks, and a chunk
  // decoded on its own turns each half into "�". A letter cut off at the cap is left out.
  const take = (decoder: StringDecoder) => (d: Buffer | string) => {
    if (over) return;
    const b = typeof d === 'string' ? Buffer.from(d) : d;
    if (bytes + b.length > cap) {
      text += decoder.write(b.subarray(0, cap - bytes));
      bytes = cap;
      over = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
      return;
    }
    bytes += b.length;
    text += decoder.write(b);
  };
  for (const s of streams) s?.on('data', take(new StringDecoder('utf8')));
  return {
    get text() {
      return text;
    },
    get over() {
      return over;
    },
  };
}

/** The caps in use: `gh` answers (a login, a PR state), a session file read, an engine's status check, `git status`. */
export const GH_OUT_CAP = 64 * 1024;
export const SESSION_FILE_CAP = 8 * 1024 * 1024;
export const STATUS_OUT_CAP = 1024 * 1024;
export const GIT_STATUS_CAP = 4 * 1024 * 1024;

export type CappedRun = { code: number | null; out: string; over: boolean; timedOut: boolean };

/**
 * `execFileSync` without blocking the service. On timeout the whole process group gets SIGTERM first (so git can
 * remove its index.lock), then SIGKILL. Never rejects: a command that cannot start gives code null.
 */
export function runCapped(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; cap: number }): Promise<CappedRun> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      // Its own process group to end it whole; Windows has none (and a detached child there gets a console window), so
      // there `child.kill` below ends git alone.
      child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return resolve({ code: null, out: '', over: false, timedOut: false });
    }
    const out = capOutput(child, [child.stdout], opts.cap);
    let timedOut = false;
    const timers: NodeJS.Timeout[] = [];
    const finish = (code: number | null) => {
      for (const t of timers) clearTimeout(t);
      resolve({ code, out: out.text, over: out.over, timedOut });
    };
    const killGroup = (signal: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, signal);
      } catch {
        child.kill(signal);
      }
    };
    timers.push(
      setTimeout(() => {
        timedOut = true;
        killGroup('SIGTERM');
        timers.push(
          setTimeout(() => {
            killGroup('SIGKILL');
            timers.push(
              setTimeout(() => {
                child.stdout?.destroy();
                finish(null);
              }, 1000),
            );
          }, 1000),
        );
      }, opts.timeoutMs),
    );
    child.once('error', () => finish(null));
    // close, not exit: all of stdout has arrived by then.
    child.once('close', (code) => finish(code));
  });
}
