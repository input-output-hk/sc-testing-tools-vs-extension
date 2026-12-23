import { Range } from 'vscode';

import { updateSuiteTests } from './test';
import { upsertCoverage, getSuiteCoveredTestIds } from './coverage';
import { createTestTree } from '../../../utils/testTree';

import type { Database, SuiteDocument, SuiteDocumentData, TestDocument } from '../collections';

// Recheck the live tree before dispatch. A webview selection can outlive a rescan.
// A supported suite can run before its backend IDs are known, but its leaves cannot.
export const getRunnableIds = async (database: Database, selection?: RunnableTestId[]): Promise<RunnableTestId[]> => {
  const suites = await database.suites.find({ selector: { protocol: { $in: ['streaming', 'tasty'] } } }).exec();
  if (!selection) return suites.map(suite => [suite.workspaceId, suite.packageName, suite.suiteName]);

  const eligible = new Set(suites.map(suite => suite.id));
  const ids = selection.filter(id => eligible.has(id.slice(0, 3).join(':')));
  const leaves = ids.filter(id => id.length === 4).map(id => id.join(':'));
  if (!leaves.length) return ids;
  const tests = await database.tests.findByIds(leaves).exec();
  return ids.filter(id => id.length === 3 || tests.get(id.join(':'))?.isStatic === false);
};

export const handleTestSuiteBuild = async (database: Database, testSuiteId: TestSuiteId): Promise<void> => {
  const [workspaceId, packageName, suiteName] = testSuiteId;

  await database.suites
    .findOne({ selector: { id: testSuiteId.join(':') } })
    .update({ $set: { isWaiting: true } });

  await database.tests
    .find({ selector: { workspaceId, packageName, suiteName } })
    .update({ $set: { isWaiting: true } });
}

export const handleTestSuiteBuildErrorEvent = async (database: Database, testJob: TestBuildJob): Promise<void> => {
  const { workspace: { id: workspaceId }, packageName, suiteName } = testJob.params;

  await database.suites
    .findOne({ selector: { id: `${workspaceId}:${packageName}:${suiteName}` } })
    .update({ $set: { status: 'invalid', isBuilding: false, isWaiting: false, isRunning: false } });

  await database.tests
    .find({ selector: { workspaceId, packageName, suiteName } })
    .update({ $set: { isBuilding: false, isWaiting: false, isRunning: false } });
}

const computeSuiteStatus = async (database: Database, suite: SuiteDocument): Promise<RunStatus> => {
  const tests: Array<TestDocument> = await database.tests.find({
    selector: {
      workspaceId: suite.workspaceId,
      packageName: suite.packageName,
      suiteName: suite.suiteName,
    }
  }).exec();

  if (tests.some(test => test.status === 'invalid')) {
    return 'invalid';
  } else if (tests.every(test => test.status === 'valid')) {
    return 'valid';
  }

  return 'undetermined';
}

const computeSuiteTime = async (database: Database, suite: SuiteDocument): Promise<number> => {
  const tests: Array<TestDocument> = await database.tests.find({
    selector: {
      workspaceId: suite.workspaceId,
      packageName: suite.packageName,
      suiteName: suite.suiteName,
    }
  }).exec();

  return tests.map(t => t.time ?? 0).reduce((sum, time) => sum + time, 0);
}

export const handleTestSuiteBuildJobEvent = async (database: Database, testJob: TestBuildJob): Promise<void> => {
  if (testJob.status === 'running') {
    const { workspace: { id: workspaceId }, packageName, suiteName } = testJob.params;

    await database.suites
      .findOne({ selector: { id: `${workspaceId}:${packageName}:${suiteName}` } })
      .update({ $set: { isWaiting: false, isBuilding: true } });

    await database.tests
      .find({ selector: { workspaceId, packageName, suiteName } })
      .update({ $set: { isWaiting: false, isBuilding: true } });
  }
}

// Plain Tasty only lists dotted names. Recover the exact source grouping
// (a test name can itself contain dots) and navigation for unambiguous matches.
async function matchTastySource(database: Database, suiteId: TestSuiteId, tests: Test[]): Promise<Test[]> {
  const [workspaceId, packageName, suiteName] = suiteId;
  const previous = await database.tests.find({ selector: { workspaceId, packageName, suiteName } }).exec();
  const byName = new Map<string, TestDocument | null>();
  for (const test of previous) {
    const key = [...test.group, test.name].join('.');
    byName.set(key, byName.has(key) ? null : test);
  }
  return tests.map(test => {
    const source = byName.get([...test.group, test.name].join('.'));
    if (!source?.location) return test;
    return { ...test, name: source.name, group: [...source.group], location: source.location };
  });
}

export const handleTestSuiteUpdateEvent = async (database: Database, event: TestSuiteUpdateEvent): Promise<void> => {
  const { workspaceId, packageName, suiteName, runStatus, tests, coverageIndex } = event.payload;
  const packageId: TestPackageId = [workspaceId, packageName];
  const suiteId: TestSuiteId = [...packageId, suiteName];

  const suiteDocument: SuiteDocument | null = await database.suites.findOne({
    selector: { id: `${workspaceId}:${packageName}:${suiteName}` }
  }).exec();

  if (!suiteDocument || suiteDocument.protocol !== (event.payload.protocol ?? 'streaming')) return;

  if (tests !== undefined) {
    const items = suiteDocument.protocol === 'tasty' ? await matchTastySource(database, suiteId, tests) : tests;
    await updateSuiteTests(database, suiteId, items, suiteDocument.isStatic);
  }

  if (coverageIndex !== undefined) {
    await upsertCoverage(database, packageId, coverageIndex);
  }

  const update: Partial<SuiteDocumentData> = {
    treeVersion: tests !== undefined ? suiteDocument.treeVersion + 1 : suiteDocument.treeVersion,
    isStatic: tests !== undefined ? false : suiteDocument.isStatic,
  };

  if (runStatus === 'building') {
    update.time = undefined;
    update.isRunning = false;
    update.isWaiting = false;
    update.isBuilding = true;
  } else if (runStatus === 'running') {
    update.time = undefined;
    update.isRunning = true;
    update.isWaiting = false;
    update.isBuilding = false;
  } else if (runStatus === 'done' || runStatus === 'idle') {
    const status = await computeSuiteStatus(database, suiteDocument);
    update.status = status;
    update.isRunning = false;
    update.isWaiting = false;
    update.isBuilding = false;
    if (runStatus === 'done') {
      update.time = await computeSuiteTime(database, suiteDocument);
    }
  }

  await suiteDocument.update({ $set: update });

  await database.tests
    .find({ selector: { workspaceId, packageName, suiteName } })
    .update({ $set: {
      isWaiting: false,
      isBuilding: update.isBuilding
    }});

  if (runStatus === 'done') {
    const coveredTestIds = await getSuiteCoveredTestIds(database, suiteId);
    await database.tests
      .findByIds(coveredTestIds)
      .update({ $set: { hasCoverage: true } });
  }
}

export const onTestSuiteUpdate = (
  database: Database,
  openState: Record<string, boolean>,
  callback: (payload: TestTreeUpdate) => void
): void => {
  database.suites.update$.subscribe(async changeEvent => {
    const document = changeEvent.documentData;

    const update: TestTreeSuiteUpdate = {
      suiteId: [document.workspaceId, document.packageName, document.suiteName]
    };

    if (document.time !== changeEvent.previousDocumentData?.time) {
      update.time = document.time;
    }

    if (document.status !== changeEvent.previousDocumentData?.status) {
      update.status = document.status;
    }

    if (document.isBuilding !== changeEvent.previousDocumentData?.isBuilding) {
      update.isBuilding = document.isBuilding;
    }

    if (document.isWaiting !== changeEvent.previousDocumentData?.isWaiting) {
      update.isWaiting = document.isWaiting;
    }

    if (document.isRunning !== changeEvent.previousDocumentData?.isRunning) {
      update.isRunning = document.isRunning;
    }

    if (document.treeVersion !== changeEvent.previousDocumentData?.treeVersion) {
      const testDocuments: Array<TestDocument> = await database.tests.find({
        selector: {
          workspaceId: document.workspaceId,
          packageName: document.packageName,
          suiteName: document.suiteName
        }
      }).exec();

      const tests: Array<Test> = testDocuments.map(testDocument => ({
        id: [
          testDocument.workspaceId,
          testDocument.packageName,
          testDocument.suiteName,
          testDocument.testId
        ],
        name: testDocument.name,
        group: testDocument.group,
        status: testDocument.status,
        isBuilding: testDocument.isBuilding,
        isWaiting: testDocument.isWaiting,
        isRunning: testDocument.isRunning,
        isStatic: testDocument.isStatic,
        hasCoverage: testDocument.hasCoverage,
        location: testDocument.location ? {
          uri: testDocument.location.uri,
          range: new Range(
            testDocument.location.range.start.line,
            testDocument.location.range.start.character,
            testDocument.location.range.end.line,
            testDocument.location.range.end.character
          )
        } : undefined,
        time: testDocument.time,
        percentage: testDocument.percentage,
        type: testDocument.type,
        failureMessage: testDocument.failureMessage,
      }));

      const packageId: TestPackageId = [document.workspaceId, document.packageName];
      const suiteId: TestSuiteId = [...packageId, document.suiteName];

      update.name = document.suiteName;
      update.protocol = document.protocol;
      update.status = document.status;
      update.isBuilding = document.isBuilding;
      update.isWaiting = document.isWaiting;
      update.isRunning = document.isRunning;
      update.isStatic = document.isStatic;
      update.time = document.time;
      update.tests = createTestTree(suiteId, openState, tests);
      update.isOpen = openState[suiteId.join(':')] ?? false;
    }

    callback({ type: 'suite', suite: update });
  });
}