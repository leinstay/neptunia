// src/setup/packages.ts: the step of `neptunia setup` that makes what the `code` agent installs packages into. The
// `run` that would call python3 and sudo is a fake that records its commands, and the state folder is a temp dir.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import fs from 'node:fs';
import path from 'node:path';
import { packagesStep } from '../../../src/setup/packages.ts';
import type { RunResult } from '../../../src/setup/install.ts';
import { tempDir } from '../../fixtures/tmp.ts';

type Rig = {
  target: Parameters<typeof packagesStep>[0];
  run: Parameters<typeof packagesStep>[1];
  calls: Array<string>;
  folder: string;
  python: { code: number; stderr: string };
};

function rig(system = false): Rig {
  const base = tempDir('nep-packages-');
  const stateHome = path.join(base, 'state');
  const folder = path.join(stateHome, 'neptunia-agent-code');
  const calls: Array<string> = [];
  const python = { code: 0, stderr: '' };
  const run = (command: string, args: ReadonlyArray<string>): Promise<RunResult> => {
    calls.push([command, ...args].join(' '));
    if (command === 'sudo' && args[0] === 'install') fs.mkdirSync(args.at(-1) ?? '', { recursive: true });
    if (command === 'python3') {
      if (python.code !== 0) return Promise.resolve({ code: python.code, stdout: '', stderr: python.stderr });
      const bin = path.join(args.at(-1) ?? '', 'bin');
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, 'pip'), '');
    }
    return Promise.resolve({ code: 0, stdout: '', stderr: '' });
  };
  return {
    target: { system, user: 'alice', group: 'staff', home: path.join(base, 'home'), stateHome },
    run,
    calls,
    folder,
    python,
  };
}

test('a fresh install gets the npm cache line and a Python environment in the state folder of the code agent', async () => {
  // Bug: the unit's PATH names venv/bin and nothing made it, so the agent has no pip; or npm has no cache it can
  // write under a read-only home and every install fails.
  const { target, run, calls, folder } = rig();
  const outcome = await packagesStep(target, run);
  assert.equal(outcome.state, 'done');
  assert.equal(fs.readFileSync(path.join(folder, '.npmrc'), 'utf8'), `cache=${path.join(folder, 'npm-cache')}\n`);
  assert.deepEqual(calls, [`python3 -m venv ${path.join(folder, 'venv')}`]);
});

test('a second run makes nothing again and keeps an .npmrc edited by hand', async () => {
  // Bug: every deploy builds the environment again over the agent's packages, or resets the npm settings of the deployment.
  const { target, run, calls, folder } = rig();
  await packagesStep(target, run);
  fs.writeFileSync(path.join(folder, '.npmrc'), 'cache=/elsewhere\nregistry=https://example.org/\n');
  calls.length = 0;
  const outcome = await packagesStep(target, run);
  assert.equal(outcome.state, 'already');
  assert.deepEqual(calls, []);
  assert.equal(
    fs.readFileSync(path.join(folder, '.npmrc'), 'utf8'),
    'cache=/elsewhere\nregistry=https://example.org/\n'
  );
});

test('a machine without the venv module keeps the Node side, says why, and stops no later step', async () => {
  // Bug: a server without python3-venv fails the step, so setup never starts the core.
  const { target, run, folder, python } = rig();
  python.code = 1;
  python.stderr = 'No module named venv';
  const outcome = await packagesStep(target, run);
  assert.equal(outcome.state, 'skipped');
  assert.match(outcome.detail, /No module named venv/);
  assert.ok(fs.existsSync(path.join(folder, '.npmrc')));
});

test('an environment left without pip by a failed run is made again', async () => {
  // Bug: `python3 -m venv` without ensurepip leaves venv/bin/python and no pip, and the next setup calls it done.
  const { target, run, calls, folder } = rig();
  fs.mkdirSync(path.join(folder, 'venv', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'venv', 'bin', 'python'), '');
  const outcome = await packagesStep(target, run);
  assert.equal(outcome.state, 'done');
  assert.deepEqual(calls, [`python3 -m venv ${path.join(folder, 'venv')}`]);
});

test('a system install makes the state folder through sudo for the unit user, and fails when sudo refuses', async () => {
  // Bug: setup writes under /var/lib as the installing user and fails, or makes the folder for root so the unit's
  // user cannot install into it.
  const { target, run, calls, folder } = rig(true);
  const outcome = await packagesStep(target, run);
  assert.equal(outcome.state, 'done');
  assert.equal(calls[0], `sudo install -d -m 0755 -o alice -g staff ${folder}`);
  const refused = rig(true);
  const denied = await packagesStep(refused.target, (command, args) =>
    command === 'sudo'
      ? Promise.resolve({ code: 1, stdout: '', stderr: 'a password is required' })
      : refused.run(command, args)
  );
  assert.equal(denied.state, 'failed');
  assert.match(denied.detail, /a password is required/);
});
