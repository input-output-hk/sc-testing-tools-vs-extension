import { expect, test } from 'bun:test';
import { getItemContext } from '../webview-ui/src/webview/testTree/components/TreeViewContextMenu/utils';
import { getPackageStatus, isSuiteRunnable } from '../webview-ui/src/webview/testTree/utils/treeUtils';

import './vscode';
const { default: Database } = await import('../src/services/database');

const workspace = { id: 'root', path: '/workspace' };
const pkgId = [workspace.id, 'sample'];
const suiteId = [...pkgId, 'mixed'];
const leafId = [...suiteId, '0'];

function tree(supportsStreaming) {
  const idle = { status: 'undetermined', isWaiting: false, isBuilding: false, isRunning: false, isStatic: true };
  const leaf = { ...idle, id: leafId, group: [], name: 'leaf', hasCoverage: false };
  const suite = {
    ...idle, id: suiteId, name: 'mixed', supportsStreaming, tests: { [leafId.join(':')]: leaf },
  };
  const plain = { ...idle, id: [...pkgId, 'plain'], name: 'plain', supportsStreaming: false, tests: {} };
  const pkg = { id: pkgId, name: 'sample', workspace, packagePath: workspace.path, suites: { mixed: suite, plain } };
  return { packages: { [pkgId.join(':')]: pkg } };
}

test('plain suites are browse-only even in a mixed package', () => {
  const pkg = tree(true).packages['root:sample'];
  const { plain, mixed } = pkg.suites;
  const menu = () => getItemContext({ type: 'package', packageNode: pkg });
  expect(isSuiteRunnable(mixed)).toBe(true);
  expect(isSuiteRunnable(plain)).toBe(false);
  expect(menu().buildableIds).toEqual([suiteId]);
  expect(menu().runnableIds).toEqual([suiteId]);
  expect(getItemContext({ type: 'suite', suiteNode: plain, suiteId: plain.id }).isRunnable).toBe(false);
  mixed.status = 'valid';
  expect(getPackageStatus(pkg).status).toBe('valid');
  mixed.supportsStreaming = false;
  expect(menu().isBuildEnabled).toBe(false);
  expect(menu().isRunnable).toBe(false);
  expect(getPackageStatus(pkg).status).toBe('undetermined');
});

test('a failed runner leaves the next suite in the same package queued', async () => {
  const db = new Database();
  await db.initialize();
  try {
    const data = tree(true);
    const next = data.packages['root:sample'].suites.plain;
    next.supportsStreaming = true;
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

test('recheck streaming support and backend IDs when the runner changes without changing test count', async () => {
  const db = new Database();
  await db.initialize();
  try {
    await db.storeStaticTestTree(tree(true));
    expect(await db.getRunnableIds()).toEqual([suiteId]);
    expect(await db.getRunnableIds([[...pkgId, 'plain'], suiteId, leafId])).toEqual([suiteId]);

    const listing = { payload: {
      workspaceId: workspace.id, packageName: 'sample', suiteName: 'mixed', runStatus: 'idle',
      tests: [{ ...tree(true).packages['root:sample'].suites.mixed.tests[leafId.join(':')], isStatic: false }],
    }};
    await db.handleTestSuiteUpdateEvent(listing);
    expect(await db.getRunnableIds([leafId, [...suiteId, '9']])).toEqual([leafId]);

    await db.refreshStaticTestTree(tree(false));
    await db.handleTestSuiteUpdateEvent(listing); // late result for the previous runner
    expect(await db.getRunnableIds([suiteId, leafId])).toEqual([]);
    expect(await db.getRunnableIds()).toEqual([]);
    const plain = (await db.fetchTestTree({})).packages['root:sample'].suites.mixed;
    expect(plain.supportsStreaming).toBe(false);
    expect(plain.isStatic).toBe(true);

    await db.refreshStaticTestTree(tree(true));
    expect(await db.getRunnableIds([suiteId, leafId])).toEqual([suiteId]);
  } finally {
    await db.database.close();
  }
});
