import { tastySuiteEvent } from './plainTasty';
import { runSuiteScript } from '../../utils/runScript';
import { parseTestSuiteBuildEvent } from '../../utils/parseTestEvent';
import { handleParseError, buildErrorEvent, sendTestRunUpdate, sendTestEvent } from './utils';

import type RpcServer from '../../index';

export const handleTestSuiteBuild = async (server: RpcServer, job: TestBuildJob, signal: AbortSignal): Promise<void> => {
  const startedOn = Date.now();
  sendTestRunUpdate(server, job, 'running', startedOn);

  try {
    const { mode, workspace, packageName, suiteName } = job.params;
    const command = await server.runners.command(mode, workspace.path, packageName, suiteName, signal);
    let listed = false;
    for await (const output of runSuiteScript(mode, workspace.path, packageName, suiteName, command, signal)) {
      if (command.tasty) {
        const tests = command.tasty.list(output.rawOutput);
        sendTestEvent(server, tastySuiteEvent(job.id, { workspaceId: workspace.id, packageName, suiteName }, 'idle', tests));
        listed = true;
        continue;
      }
      try {
        const testEvent = parseTestSuiteBuildEvent(
          job.id,
          job.params.workspace.id,
          job.params.packageName,
          job.params.suiteName,
          output
        );
        if (testEvent !== null) {
          listed = true;
          sendTestEvent(server, testEvent);
        }
      } catch (error) {
        handleParseError(error);
      }

      if (signal.aborted) return;
    }
    if (!listed) throw new Error(`nix ${command.runner} returned no valid suite_started event for ${suiteName}`);
  } catch (error) {
    if (signal.aborted) return;
    sendTestEvent(server, buildErrorEvent(job, error));
    sendTestRunUpdate(server, job, 'failed', startedOn, Date.now());
    return;
  }

  if (signal.aborted) return;
  sendTestRunUpdate(server, job, 'success', startedOn, Date.now());
};
