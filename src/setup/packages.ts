// The packages step of `neptunia setup` (src/setup/run.ts, docs/errands.md): what the errand agent `code` installs
// packages into. The agent's unit puts `venv/bin` and `node_modules/.bin` of its state folder first on `PATH`
// (deploy/neptunia-agent-code.service) and sees its home read-only, so the step makes the state folder, an `.npmrc`
// there that points npm's cache into it, and a Python environment of the folder's own. The environment does not see
// the system's Python packages, so its `pip` keeps every version in it consistent. Python is optional: a machine
// without the `venv` module keeps the Node side, and the step says why it made no environment.

import fs from 'node:fs';
import path from 'node:path';
import { whyFailed } from './install.ts';
import type { RunResult, UnitTarget } from './install.ts';

/** The state folder of the unit of `code`, `StateDirectory=` of its template. */
const FOLDER = 'neptunia-agent-code';

export type PackagesTarget = Pick<UnitTarget, 'system' | 'user' | 'group' | 'home' | 'stateHome'>;
type Run = (command: string, args: ReadonlyArray<string>, options?: { timeoutMs?: number }) => Promise<RunResult>;
type Outcome = { state: 'done' | 'already' | 'failed' | 'skipped'; detail: string };

/** The folder systemd keeps the state folders of the scope's units under. */
function stateHomeOf(target: PackagesTarget): string {
  if (target.stateHome !== undefined) return target.stateHome;
  return target.system ? '/var/lib' : path.join(target.home, '.local', 'state');
}

/** Makes the state folder, the npm cache line and the Python environment that are missing. */
export async function packagesStep(target: PackagesTarget, run: Run): Promise<Outcome> {
  const folder = path.join(stateHomeOf(target), FOLDER);
  const made: Array<string> = [];
  if (!fs.existsSync(folder)) {
    if (target.system) {
      // The installing user cannot write under /var/lib, and the unit's user must own the folder.
      const owned = await run('sudo', ['install', '-d', '-m', '0755', '-o', target.user, '-g', target.group, folder]);
      if (owned.code !== 0) return { state: 'failed', detail: `sudo install -d ${folder}: ${whyFailed(owned)}` };
    } else fs.mkdirSync(folder, { recursive: true });
    made.push('the state folder');
  }
  const npmrc = path.join(folder, '.npmrc');
  if (!fs.existsSync(npmrc)) {
    fs.writeFileSync(npmrc, `cache=${path.join(folder, 'npm-cache')}\n`);
    made.push('.npmrc');
  }
  const venv = path.join(folder, 'venv');
  // A run without ensurepip leaves an environment with no pip, so pip is what says the environment is whole.
  if (!fs.existsSync(path.join(venv, 'bin', 'pip'))) {
    const built = await run('python3', ['-m', 'venv', venv], { timeoutMs: 120_000 });
    if (built.code !== 0)
      return { state: 'skipped', detail: `no Python environment for the code agent: ${whyFailed(built)}` };
    made.push('the Python environment');
  }
  return made.length === 0
    ? { state: 'already', detail: `the code agent's package folders are in ${folder}` }
    : { state: 'done', detail: `${made.join(', ')} made in ${folder}` };
}
