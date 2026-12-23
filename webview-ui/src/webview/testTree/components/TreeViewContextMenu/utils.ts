import {
  getGroupTestRunnableIds,
  isTestRunnable,
  getPackageStatus,
  getPackageSuiteIds,
  isSuiteRunnable,
} from '../../utils/treeUtils';

interface ItemContext {
  isRunnable: boolean;
  isBuildable: boolean;
  isBuildEnabled: boolean;
  hasLocation: boolean;
  hasResults: boolean;
  hasCoverage: boolean;
  runnableIds: Array<RunnableTestId>;
  buildableIds?: Array<TestSuiteId>;
  locationId?: TestId;
  test?: Test;
}

export const getItemContext = (item: TestTreeItem): ItemContext => {
  switch (item.type) {
    case 'package':
      return getPackageContext(item.packageNode);
    case 'suite':
      return getSuiteContext(item.suiteId, item.suiteNode);
    case 'node':
      return getNodeContext(item.node);
  }
};

const getPackageContext = (packageNode: TestPackage): ItemContext => {
  const status = getPackageStatus(packageNode);
  const suiteIds = getPackageSuiteIds(packageNode);
  const isRunnable = suiteIds.length > 0 && !status.isRunning && !status.isBuilding && !status.isWaiting;
  return {
    isRunnable,
    isBuildable: true,
    isBuildEnabled: isRunnable,
    hasLocation: false,
    hasResults: false,
    hasCoverage: false,
    runnableIds: suiteIds,
    buildableIds: suiteIds,
  };
};

const getSuiteContext = (suiteId: TestSuiteId, suiteNode: TestSuite): ItemContext => {
  const isRunnable = isSuiteRunnable(suiteNode);
  return {
    isRunnable,
    isBuildable: true,
    isBuildEnabled: isRunnable,
    hasLocation: false,
    hasResults: false,
    hasCoverage: false,
    runnableIds: isRunnable ? [suiteId] : [],
    buildableIds: isRunnable ? [suiteId] : [],
  };
};

const getNodeContext = (node: TestTreeNode): ItemContext => {
  if (node.type === 'group') {
    const runnableIds = getGroupTestRunnableIds(node as TestTreeGroupNode);
    return {
      isRunnable: runnableIds.length > 0,
      isBuildable: false,
      isBuildEnabled: false,
      hasLocation: false,
      hasResults: false,
      hasCoverage: false,
      runnableIds,
    };
  } else {
    const test = (node as TestTreeTestNode).test;
    return {
      isRunnable: isTestRunnable(test),
      isBuildable: false,
      isBuildEnabled: false,
      hasLocation: test.location !== undefined,
      hasResults: test.type !== undefined && test.type !== 'unit-test',
      hasCoverage: test.hasCoverage === true,
      runnableIds: [test.id],
      locationId: test.location !== undefined ? test.id : undefined,
      test,
    };
  }
};
