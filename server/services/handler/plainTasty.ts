import type RpcServer from '../../index';
import type { PlainTasty, TastyCase, TastyResult } from '../plainTasty';
import { ScriptExecutionError, type ScriptOutput } from '../../utils/runScript';
import { sendTestEvent } from './utils';

export function tastySuiteEvent(
  jobId: string, suite: TestRun, runStatus: TestSuiteUpdateEvent['payload']['runStatus'], items?: TastyCase[]
): TestSuiteUpdateEvent {
  const { workspaceId, packageName, suiteName } = suite;
  const tests = items?.map((item): Test => ({
    id: [workspaceId, packageName, suiteName, item.id],
    name: item.count > 1 ? `${item.name} (×${item.count})` : item.name,
    group: item.group,
    status: 'undetermined',
    isBuilding: false,
    isWaiting: false,
    isRunning: false,
    isStatic: false,
    hasCoverage: false,
    type: 'unit-test',
  }));
  return {
    eventType: 'test-suite-update', testJobId: jobId,
    payload: { workspaceId, packageName, suiteName, protocol: 'tasty', runStatus, tests },
  };
}

export async function runPlainTasty(
  server: RpcServer, jobId: string, suite: TestRun, tasty: PlainTasty,
  output: AsyncIterable<ScriptOutput>, signal: AbortSignal
): Promise<void> {
  sendTestEvent(server, tastySuiteEvent(jobId, suite, 'running'));
  let stdout = '';
  let failure: ScriptExecutionError | undefined;
  try {
    for await (const chunk of output) stdout += chunk.rawOutput;
  } catch (error) {
    // Tasty exits 1 for failed assertions. A failed build also exits 1.
    // Only a complete report with failed tests explains that exit code.
    if (!(error instanceof ScriptExecutionError) || error.data.exitCode !== 1) throw error;
    failure = error;
    stdout = error.data.stdout;
  }
  if (signal.aborted) return;

  let results: TastyResult[];
  try {
    results = tasty.results(stdout, suite.testIds);
  } catch (error) {
    throw failure ?? error;
  }
  if (failure && results.every(result => result.passed)) throw failure;

  if (!suite.testIds) sendTestEvent(server, tastySuiteEvent(jobId, suite, 'running', results));
  for (const result of results) {
    const event: TestUpdateEvent = {
      eventType: 'test-update', testJobId: jobId,
      payload: {
        id: [suite.workspaceId, suite.packageName, suite.suiteName, result.id],
        status: result.passed ? 'valid' : 'invalid',
        time: result.time,
        failureMessage: result.failureMessage,
        type: 'unit-test',
      },
    };
    sendTestEvent(server, event);
  }
  sendTestEvent(server, tastySuiteEvent(jobId, suite, 'done'));
}
