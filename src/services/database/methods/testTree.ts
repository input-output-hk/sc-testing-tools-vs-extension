import { shouldUpdateSuiteTestList } from './test';
import { createTestTree } from '../../../utils/testTree';

import type { Database, PackageDocument, SuiteDocument, TestDocument } from '../collections';

export const refreshStaticTestTree = async (database: Database, testTree: StaticTestTree): Promise<void> => {
  const packages = new Set<string>(Object.keys(testTree.packages));
  const packageDocuments = await database.packages.find().exec();
  for (const packageDocument of packageDocuments) {
    const { workspaceId, packageName } = packageDocument;
    const packageId = `${workspaceId}:${packageName}`;
    const packageQuery = { selector: { workspaceId, packageName } };
    if (!packages.has(packageId)) {
      await packageDocument.remove();
      await database.suites.find(packageQuery).remove();
      await database.tests.find(packageQuery).remove();
    } else {
      packages.delete(packageId);
      const suites = new Set<string>(Object.keys(testTree.packages[packageId].suites));
      const suiteDocuments = await database.suites.find(packageQuery).exec();
      for (const suiteDocument of suiteDocuments) {
        const { suiteName } = suiteDocument;
        const suiteQuery = { selector: { workspaceId, packageName, suiteName } };
        if (!suites.has(suiteName)) {
          await suiteDocument.remove();
          await database.tests.find(suiteQuery).remove();
        } else {
          const next = testTree.packages[packageId].suites[suiteName];
          const testDocuments = await database.tests.find(suiteQuery).exec();
          // Changing the runner invalidates backend IDs even if the test count is unchanged.
          if (next.supportsStreaming !== suiteDocument.supportsStreaming || Object.keys(next.tests).length !== testDocuments.length) {
            await suiteDocument.remove();
            await database.tests.find(suiteQuery).remove();
          } else {
            suites.delete(suiteName);
          }
        }
      }
      for (const suiteName of suites) {
        await storeStaticTestSuite(database, testTree.packages[packageId].suites[suiteName]);
      }
    }
  }
  if (packages.size > 0) {
    const createTree: StaticTestTree = { packages: {} };
    for (const packageId of packages) {
      createTree.packages[packageId] = testTree.packages[packageId];
    }
    await storeStaticTestTree(database, createTree);
  }
};

export const storeStaticTestTree = async (database: Database, testTree: StaticTestTree): Promise<void> => {
  for (const testPackage of Object.values(testTree.packages)) {
    await database.packages.upsert({
      id: `${testPackage.workspace.id}:${testPackage.name}`,
      workspaceId: testPackage.workspace.id,
      workspacePath: testPackage.workspace.path,
      packageName: testPackage.name,
      packagePath: testPackage.packagePath
    });
    for (const suite of Object.values(testPackage.suites)) {
      await storeStaticTestSuite(database, suite);
    }
  }
};

const storeStaticTestSuite = async (database: Database, testSuite: StaticTestSuite): Promise<void> => {
  const suiteDocument: SuiteDocument | null = await database.suites.findOne({
    selector: {
      id: testSuite.id.join(':')
    }
  }).exec();

  if (suiteDocument === null) {
    await database.suites.insert({
      id: testSuite.id.join(':'),
      workspaceId: testSuite.id[0],
      packageName: testSuite.id[1],
      suiteName: testSuite.name,
      supportsStreaming: testSuite.supportsStreaming,
      status: testSuite.status,
      isBuilding: testSuite.isBuilding,
      isWaiting: testSuite.isWaiting,
      isRunning: testSuite.isRunning,
      isStatic: testSuite.isStatic,
      time: testSuite.time,
      treeVersion: 0,
    });
  } else {
    await suiteDocument.update({
      $set: {
        status: testSuite.status,
        supportsStreaming: testSuite.supportsStreaming,
        isWaiting: testSuite.isWaiting,
        isRunning: testSuite.isRunning,
        isStatic: testSuite.isStatic,
        time: testSuite.time,
        treeVersion: suiteDocument.treeVersion + 1,
      }
    });
  }

  await storeStaticTestList(database, testSuite.id, testSuite.tests);
};

const storeStaticTestList = async (database: Database, testSuiteId: TestSuiteId, testList: GenericMap<Test>): Promise<void> => {
  if (await shouldUpdateSuiteTestList(database, testSuiteId, testList)) {
    const [workspaceId, packageName, suiteName] = testSuiteId;
    await database.tests.find({
      selector: { workspaceId, packageName, suiteName }
    }).remove();
  }

  await database.tests.bulkUpsert(
    Object.values(testList).map(test => ({
      id: test.id.join(':'),
      workspaceId: test.id[0],
      packageName: test.id[1],
      suiteName: test.id[2],
      testId: test.id[3],
      name: test.name,
      group: test.group,
      status: test.status,
      isBuilding: test.isBuilding,
      isWaiting: test.isWaiting,
      isRunning: test.isRunning,
      isStatic: test.isStatic,
      location: test.location,
      time: test.time,
      percentage: test.percentage,
    }))
  );
};

export const fetchTestTree = async (database: Database, openState: Record<string, boolean>): Promise<TestTree> => {
  const testTree: TestTree = { packages: {} };

  const packageDocuments: Array<PackageDocument> = await database.packages.find().exec();
  for (const packageDocument of packageDocuments) {
    const packageId: TestPackageId = [packageDocument.workspaceId, packageDocument.packageName];
    const packageNode: TestPackage = {
      id: packageId,
      workspace: {
        id: packageDocument.workspaceId,
        path: packageDocument.workspacePath
      },
      name: packageDocument.packageName,
      packagePath: packageDocument.packagePath,
      isOpen: openState[packageId.join(':')] ?? false,
      suites: {}
    };

    const suiteDocuments: Array<SuiteDocument> = await database.suites.find({
      selector: {
        workspaceId: packageDocument.workspaceId,
        packageName: packageDocument.packageName
      }
    }).exec();

    for (const suiteDocument of suiteDocuments) {
      const suiteId: TestSuiteId = [suiteDocument.workspaceId, suiteDocument.packageName, suiteDocument.suiteName];
      const suiteNode: TestSuite = {
        id: suiteId,
        name: suiteDocument.suiteName,
        supportsStreaming: suiteDocument.supportsStreaming,
        status: suiteDocument.status,
        isBuilding: suiteDocument.isBuilding,
        isWaiting: suiteDocument.isWaiting,
        isRunning: suiteDocument.isRunning,
        isStatic: suiteDocument.isStatic,
        time: suiteDocument.time,
        isOpen: openState[suiteId.join(':')] ?? false,
        tests: {}
      };
      packageNode.suites[suiteNode.name] = suiteNode;

      const testDocuments: Array<TestDocument> = await database.tests.find({
        selector: {
          workspaceId: suiteDocument.workspaceId,
          packageName: suiteDocument.packageName,
          suiteName: suiteDocument.suiteName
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
          range: {
            start: {
              line: testDocument.location.range.start.line,
              character: testDocument.location.range.start.character,
            },
            end: {
              line: testDocument.location.range.end.line,
              character: testDocument.location.range.end.character,
            },
          },
        } : undefined,
        time: testDocument.time,
        percentage: testDocument.percentage,
        type: testDocument.type,
        failureMessage: testDocument.failureMessage,
      }));

      suiteNode.tests = createTestTree(suiteId, openState, tests);
    }
    
    testTree.packages[packageId.join(':')] = packageNode;
  }

  return testTree;
};

export const handleTestRunStop = async (database: Database): Promise<void> => {
  database.suites.find().update({ $set: { isWaiting: false, isBuilding: false, isRunning: false } });
  database.tests.find().update({ $set: { isWaiting: false, isBuilding: false, isRunning: false } });
};

export const clearTestTreeResults = async (database: Database): Promise<void> => {
  await database.suites.find().update({ $set: { status: 'undetermined', time: undefined } });
  await database.tests.find().update({ $set: {
    status: 'undetermined',
    type: undefined,
    time: undefined,
    percentage: undefined,
    failureMessage: undefined,
    hasCoverage: false
  }});
};