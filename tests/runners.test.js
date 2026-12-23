import { expect, mock, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SuiteRunners } from '../server/services/suiteRunners';

const signal = new AbortController().signal;
const packages = [
  { name: 'one', projectFile: 'cabal.project', suites: [
    { name: 'named', entryPoint: 'STREAMING' },
    { name: 'plain', entryPoint: 'UPSTREAM' },
  ] },
  { name: 'two', projectFile: 'cabal.project.extra', suites: [{ name: 'other', entryPoint: 'STREAMING' }] },
];
const routes = { 'one:test:named': 'run', 'two:test:other': 'develop' };

test('one lazy lookup for all streaming suites per workspace and mode', async () => {
  const probe = mock(async () => routes);
  const runners = new SuiteRunners(probe);
  runners.register('/ws', packages);
  const named = (mode = 'nix') => runners.command(mode, '/ws', 'one', 'named', signal);
  await expect(runners.command('nix', '/ws', 'one', 'plain', signal)).rejects.toThrow('No streaming suite');
  expect(probe).not.toHaveBeenCalled();

  const results = await Promise.all([named(), runners.command('nix', '/ws', 'two', 'other', signal)]);
  expect(results[0].runner).toBe('run');
  expect(results[1]).toMatchObject({ runner: 'develop', projectFile: 'cabal.project.extra' });
  expect(probe).toHaveBeenCalledWith('nix', '/ws', Object.keys(routes), signal);
  runners.finishBatch();
  runners.register('/ws', packages);
  await named();
  expect(probe).toHaveBeenCalledTimes(1);
  await named('docker');
  expect(probe).toHaveBeenCalledTimes(2);
  runners.invalidate('/ws');
  await named();
  expect(probe).toHaveBeenCalledTimes(3);
  runners.register('/ws', [packages[0]]);
  await named();
  expect(probe).toHaveBeenCalledTimes(4);
  runners.retain([]);
  await expect(named()).rejects.toThrow('No streaming suite');
});

test('failed lookups are shared within a batch and retried on the next action', async () => {
  const probe = mock(async () => routes).mockRejectedValueOnce(new Error('flake evaluation failed'));
  const runners = new SuiteRunners(probe);
  runners.register('/ws', packages);
  const named = () => runners.command('nix', '/ws', 'one', 'named', signal);
  await expect(named()).rejects.toThrow('flake evaluation failed');
  await expect(named()).rejects.toThrow('flake evaluation failed');
  expect(probe).toHaveBeenCalledTimes(1);
  runners.finishBatch();
  expect((await named()).runner).toBe('run');
  expect(probe).toHaveBeenCalledTimes(2);
});

test('a missing shell only blocks suites without a target', async () => {
  const runners = new SuiteRunners(async () => ({ ...routes, 'two:test:other': null }));
  runners.register('/ws', packages);
  await expect(runners.command('nix', '/ws', 'two', 'other', signal)).rejects.toThrow('default development shell');
  expect((await runners.command('nix', '/ws', 'one', 'named', signal)).runner).toBe('run');
});

function execute(root, args, env = {}) {
  return spawnSync('bash', [resolve('scripts/execute.sh'), 'nix', ...args, '--project-path', root], {
    env: { ...process.env, ...env }, encoding: 'utf8',
  });
}

test.skipIf(!Bun.which('nix'))('resolve names without building targets or evaluating the shell', () => {
  const root = mkdtempSync(join(tmpdir(), 'pbt-flake-'));
  try {
    const lookup = (shell) => {
      writeFileSync(join(root, 'flake.nix'), `{
        outputs = { self }: {
          apps.\${builtins.currentSystem}."one:test:named" = throw "forced target";
          ${shell}
        };
      }`);
      const result = execute(root, ['resolve', '--targets', JSON.stringify(Object.keys(routes))]);
      expect(result.stderr + result.stdout).not.toContain('forced target');
      expect(result.status).toBe(0);
      return JSON.parse(result.stdout);
    };
    expect(lookup('devShells.${builtins.currentSystem}.default = throw "forced shell";')).toEqual(routes);
    expect(lookup('')).toEqual({ ...routes, 'two:test:other': null });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('Cabal receives test IDs, rounds and project file while hook output stays off stdout', () => {
  const root = mkdtempSync(join(tmpdir(), 'pbt workspace '));
  try {
    writeFileSync(join(root, 'nix'), `#!/bin/bash
      if [[ $1 == run ]]; then echo "build failed" >&2; exit 17; fi
      [[ $1 == develop ]] || exit 1
      echo "shell hook"
      cd /
      while [[ $1 != -c ]]; do shift; done
      shift
      exec "$@"
    `, { mode: 0o755 });
    writeFileSync(join(root, 'cabal'), `#!/bin/bash
      printf '%s\\n' "$PWD" "$TASTY_QUICKCHECK_TESTS" "$@"
    `, { mode: 0o755 });
    const env = { PATH: root + ':' + process.env.PATH, TASTY_QUICKCHECK_TESTS: '42' };
    const params = ['--package', 'two', '--suite', 'other'];
    const result = execute(root, ['run', ...params, '--runner', 'develop', '--test-id', '0,12',
      '--round', '9', '--project-file', 'cabal.project.extra'], env);
    expect(result.status).toBe(0);
    expect(result.stderr.trim()).toBe('shell hook');
    expect(result.stdout.trim().split('\n')).toEqual([
      root, '9', 'test', '-v0', 'two:test:other', '--test-show-details=direct', '--project-file=cabal.project.extra',
      '--test-option=--streaming-json', '--test-option=--test-id', '--test-option=0,12',
    ]);
    const list = execute(root, ['list', ...params, '--runner', 'develop'], env);
    expect(list.stdout).toContain('--test-option=--list-tests-json');
    expect(list.stdout.split('\n')[1]).toBe('');
    const failed = execute(root, ['run', ...params, '--runner', 'run'], env);
    expect(failed.status).toBe(17);
    expect(failed.stderr.trim()).toBe('build failed');
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
