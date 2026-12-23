import { expect, test } from 'bun:test';
import { getItemContext } from '../webview-ui/src/webview/testTree/components/TreeViewContextMenu/utils';
import { getPackageStatus, isSuiteRunnable } from '../webview-ui/src/webview/testTree/utils/treeUtils';

import './vscode';
const { default: Database } = await import('../src/services/database');

const workspace = { id: 'root', path: '/workspace' };
const pkgId = [workspace.id, 'sample'];
const suiteId = [...pkgId, 'mixed'];
const leafId = [...suiteId, '0'];

function tree(protocol) {
  const idle = { status: 'undetermined', isWaiting: false, isBuilding: false, isRunning: false, isStatic: true };
  const leaf = { ...idle, id: leafId, group: [], name: 'leaf', hasCoverage: false };
  const suite = {
    ...idle, id: suiteId, name: 'mixed', protocol, tests: { [leafId.join(':')]: leaf },
  };
  const plain = { ...idle, id: [...pkgId, 'plain'], name: 'plain', protocol: 'browse', tests: {} };
  const pkg = { id: pkgId, name: 'sample', workspace, packagePath: workspace.path, suites: { mixed: suite, plain } };
  return { packages: { [pkgId.join(':')]: pkg } };
}

test('unsupported suites are browse-only even in a mixed package', () => {
  const pkg = tree('streaming').packages['root:sample'];
  const { plain, mixed } = pkg.suites;
  const menu = () => getItemContext({ type: 'package', packageNode: pkg });
  expect(isSuiteRunnable(mixed)).toBe(true);
  expect(isSuiteRunnable(plain)).toBe(false);
  expect(menu().buildableIds).toEqual([suiteId]);
  expect(menu().runnableIds).toEqual([suiteId]);
  expect(getItemContext({ type: 'suite', suiteNode: plain, suiteId: plain.id }).isRunnable).toBe(false);
  mixed.status = 'valid';
  expect(getPackageStatus(pkg).status).toBe('valid');
  mixed.protocol = 'browse';
  expect(menu().isBuildEnabled).toBe(false);
  expect(menu().isRunnable).toBe(false);
  expect(getPackageStatus(pkg).status).toBe('undetermined');
});

test('plain Tasty lists and runs alongside streaming, preserves navigation and shows failures', async () => {
  const db = new Database();
  await db.initialize();
  try {
    const data = tree('streaming');
    const pkg = data.packages['root:sample'];
    const { mixed, plain } = pkg.suites;
    mixed.protocol = 'tasty';
    plain.protocol = 'streaming';
    const leaf = mixed.tests[leafId.join(':')];
    leaf.name = 'with.dot';
    leaf.group = ['constructor'];
    leaf.location = { uri: 'Spec.hs', range: { start: { line: 2, character: 0 }, end: { line: 2, character: 8 } } };
    const context = getItemContext({ type: 'package', packageNode: pkg });
    expect(context.runnableIds).toEqual([suiteId, plain.id]);
    expect(context.buildableIds).toEqual([suiteId, plain.id]);
    await db.storeStaticTestTree(data);
    expect(await db.getRunnableIds([suiteId, plain.id, leafId])).toEqual([suiteId, plain.id]);
    const listing = {
      workspaceId: workspace.id, packageName: 'sample', suiteName: 'mixed', runStatus: 'idle',
      tests: [{ ...leaf, location: undefined, group: ['constructor', 'with'], name: 'dot', isStatic: false }],
    };
    await db.handleTestSuiteUpdateEvent({ payload: listing }); // stale streaming event
    expect(await db.getRunnableIds([leafId])).toEqual([]);
    await db.handleTestSuiteUpdateEvent({ payload: { ...listing, protocol: 'tasty' } });
    expect(await db.getRunnableIds([leafId])).toEqual([leafId]);
    await db.handleTestUpdateEvent({ testJobId: 'job', payload: {
      id: leafId, status: 'invalid', failureMessage: 'expected 2', type: 'unit-test', time: 40,
    } });
    const suite = (await db.fetchTestTree({})).packages['root:sample'].suites.mixed;
    const node = suite.tests.constructor.nodes[leafId.join(':')];
    expect(node.test.name).toBe('with.dot');
    expect(node.test.location.uri).toBe('Spec.hs');
    expect(node.test.failureMessage).toBe('expected 2');
    expect(getItemContext({ type: 'node', node }).hasResults).toBe(true);
    expect(getItemContext({ type: 'node', node }).hasCoverage).toBe(false);
  } finally {
    await db.database.close();
  }
});

test('a failed runner leaves the next suite in the same package queued', async () => {
  const db = new Database();
  await db.initialize();
  try {
    const data = tree('streaming');
    const next = data.packages['root:sample'].suites.plain;
    next.protocol = 'tasty';
    await db.storeStaticTestTree(data);
    await db.handleTestRun([suiteId, next.id]);
    await db.handleTestRunErrorEvent({ payload: {
      job: { type: 'run', params: { workspace, testIds: [suiteId, next.id] } },
      failedTestRun: { workspaceId: workspace.id, packageName: 'sample', suiteName: 'mixed' },
    } });
    const suites = (await db.fetchTestTree({})).packages['root:sample'].suites;
    expect(suites.mixed.status).toBe('invalid');
    expect(suites.mixed.isWaiting).toBe(false);
    expect(suites.plain.isWaiting).toBe(true);
    expect(suites.plain.status).toBe('undetermined');
  } finally {
    await db.database.close();
  }
});

test('recheck the protocol and backend IDs when the runner changes without changing test count', async () => {
  const db = new Database();
  await db.initialize();
  try {
    await db.storeStaticTestTree(tree('streaming'));
    expect(await db.getRunnableIds()).toEqual([suiteId]);
    expect(await db.getRunnableIds([[...pkgId, 'plain'], suiteId, leafId])).toEqual([suiteId]);

    const listing = { payload: {
      workspaceId: workspace.id, packageName: 'sample', suiteName: 'mixed', runStatus: 'idle',
      tests: [{ ...tree('streaming').packages['root:sample'].suites.mixed.tests[leafId.join(':')], isStatic: false }],
    }};
    await db.handleTestSuiteUpdateEvent(listing);
    expect(await db.getRunnableIds([leafId, [...suiteId, '9']])).toEqual([leafId]);

    await db.refreshStaticTestTree(tree('browse'));
    await db.handleTestSuiteUpdateEvent(listing); // late result for the previous runner
    expect(await db.getRunnableIds([suiteId, leafId])).toEqual([]);
    expect(await db.getRunnableIds()).toEqual([]);
    const plain = (await db.fetchTestTree({})).packages['root:sample'].suites.mixed;
    expect(plain.protocol).toBe('browse');
    expect(plain.isStatic).toBe(true);

    await db.refreshStaticTestTree(tree('streaming'));
    expect(await db.getRunnableIds([suiteId, leafId])).toEqual([suiteId]);
  } finally {
    await db.database.close();
  }
});
