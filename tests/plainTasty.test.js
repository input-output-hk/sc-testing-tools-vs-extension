import { expect, test } from 'bun:test';
import { PlainTasty } from '../server/services/plainTasty';
import { runPlainTasty } from '../server/services/handler/plainTasty';
import { ScriptExecutionError } from '../server/utils/runScript';

test('plain Tasty lists exact names, escapes patterns and groups identical names', () => {
  const suite = new PlainTasty();
  const tests = suite.list('bitwise.N-queens.test.9.6.8 queens\r\n'.repeat(3) + 'demo.quotes "x" \\ y\n');
  expect(tests).toHaveLength(2);
  expect(tests[0].count).toBe(3);
  expect(suite.pattern(['0', '1', '0'])).toBe(
    '($0 == "bitwise.N-queens.test.9.6.8 queens") || ($0 == "demo.quotes \\"x\\" \\\\ y")'
  );
  expect(() => suite.pattern([])).toThrow('Empty');
  expect(() => suite.pattern(['9'])).toThrow('Refresh');
});

test('one failed duplicate fails the grouped result and includes only its diagnostics', () => {
  const suite = new PlainTasty();
  suite.list('demo.nested.dup\ndemo.nested.dup\ndemo.after\n');
  const results = suite.results([
    'demo',
    '  nested',
    '    dup:          OK (0.01s)',
    '    dup:          FAIL (0.02s)',
    '      Test.hs:4:',
    '      expected: OK',
    '      got: FAIL',
    '  after:          OK',
    '    +++ OK, passed 100 tests.',
    '',
    '1 out of 3 tests failed (0.03s)',
  ].join('\r\n'));
  expect(results[0]).toMatchObject({
    id: '0', name: 'dup', group: ['demo', 'nested'], count: 2, passed: false,
    time: 30, failureMessage: 'Test.hs:4:\nexpected: OK\ngot: FAIL',
  });
  expect(results[1]).toMatchObject({ id: '1', name: 'after', count: 1, passed: true });
});

test('full run needs no prior listing, partial run keeps the other test IDs', () => {
  const suite = new PlainTasty();
  const tests = suite.results('demo\n  a: b: OK\n  c:    OK (0.15s)\n\nAll 2 tests passed (0.15s)\n');
  expect(tests.map(t => t.name)).toEqual(['a: b', 'c']);
  expect(suite.results('demo\n  c: OK\nAll 1 tests passed (0.00s)', ['1'])[0].id).toBe('1');
  expect(suite.pattern(['0'])).toBe('($0 == "demo.a: b")');
  expect(suite.list('demo.c\ndemo.other\n').map(t => t.id)).toEqual(['1', '2']);
  expect(() => suite.pattern(['0'])).toThrow('Refresh');
});

test('reject incomplete and mismatched reports instead of inventing a passing result', () => {
  const suite = new PlainTasty();
  expect(() => suite.list('')).toThrow('no tests');
  suite.list('a\nb');
  expect(() => suite.results('a: OK')).toThrow('summary');
  expect(() => suite.results('All 0 tests passed (0.00s)')).toThrow('no tests');
  expect(() => suite.results('a: OK\nAll 2 tests passed (0.00s)')).toThrow('count');
  expect(() => suite.results('a: FAIL\nAll 1 tests passed (0.00s)')).toThrow('failures');
  expect(() => suite.results('b: OK\nAll 1 tests passed (0.00s)', ['0'])).toThrow('selection');
  expect(() => suite.results('a: OK\nb: OK\nAll 2 tests passed (0.01s)', ['0'])).toThrow('selection');
});

test('only a complete Tasty failure report explains a nonzero process exit', async () => {
  const events = [];
  const server = { getConnection: () => ({ sendNotification: (_, event) => events.push(event) }) };
  const suite = { workspaceId: 'ws', packageName: 'pkg', suiteName: 'plain' };
  const run = (stdout, exitCode) => {
    async function* output() {
      throw new ScriptExecutionError({ stdout, exitCode, stderr: 'cabal failed' }, 'cabal failed');
    }
    return runPlainTasty(server, 'job', suite, new PlainTasty(), output(), new AbortController().signal);
  };
  await expect(run('', 1)).rejects.toThrow('cabal failed');
  await expect(run('x: OK\nAll 1 tests passed (0.01s)', 1)).rejects.toThrow('cabal failed');
  const report = 'x: OK (0.01s)\nx: FAIL (0.05s)\n  expected 2\n1 out of 2 tests failed (0.06s)';
  await expect(run(report, 2)).rejects.toThrow('cabal failed');
  expect(events.every(e => e.payload.runStatus === 'running')).toBe(true);
  events.length = 0;
  await run(report, 1);
  expect(events[1].payload.tests[0]).toMatchObject({ name: 'x (×2)', hasCoverage: false, isStatic: false });
  expect(events[2].payload).toMatchObject({ status: 'invalid', time: 60, failureMessage: 'expected 2' });
  expect(events.at(-1).payload.runStatus).toBe('done');
});
