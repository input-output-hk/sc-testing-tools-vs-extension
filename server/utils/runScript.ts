import { spawn, type ChildProcess } from 'child_process';
import * as path from 'path';
import type { PlainTasty } from '../services/plainTasty';

export interface ScriptOutput {
  child: ChildProcess;
  rawOutput: string;
  parsed: unknown;
}

export class ScriptExecutionError extends Error {
  public readonly data: ScriptExecutionErrorData;

  constructor(data: ScriptExecutionErrorData, message: string) {
    super(message);
    this.name = 'ScriptExecutionError';
    this.data = data;
  }
}

export type Runner = 'run' | 'develop';
export type Routes = Record<string, Runner | null>;
export interface SuiteCommand {
  runner: Runner;
  tasty?: PlainTasty;
  projectFile?: string;
  packageDir?: string;
}

function getScriptBasePath(): string {
  if (process.versions.bun) {
    return path.join(path.dirname(process.execPath), '..', 'scripts');
  }
  return path.join(__dirname, '..', '..', '..', 'scripts');
}

function buildScriptExecutionMessage(data: ScriptExecutionErrorData): string {
  const exitCode = data.exitCode === null ? 'unknown' : String(data.exitCode);
  const commandOutput = data.stderr.trim() || data.stdout.trim();
  if (commandOutput.length > 0) {
    return `Script ${path.basename(data.scriptPath)} failed (exit code ${exitCode}): ${commandOutput}`;
  }
  return `Script ${path.basename(data.scriptPath)} failed (exit code ${exitCode})`;
}

async function* runScript(scriptPath: string, params: string[], signal: AbortSignal, text = false): AsyncGenerator<ScriptOutput> {
  if (signal.aborted) return;
  const scriptParams = params;
  const child = spawn('bash', [scriptPath, ...scriptParams], { env: process.env, detached: true });
  const stopChild = () => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  };
  signal.addEventListener('abort', stopChild, { once: true });
  if (signal.aborted) stopChild();
  const processStatePromise = new Promise<{ exitCode: number | null; spawnError: Error | null }>((resolve) => {
    child.once('error', (spawnError: Error) => resolve({ exitCode: null, spawnError }));
    child.once('close', (exitCode: number | null) => resolve({ exitCode, spawnError: null }));
  });

  let stdoutBuffer = '';
  let stdout = '';
  let stderr = '';

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');

  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });

  try {
    for await (const chunk of child.stdout) {
      const content = chunk.toString();
      stdout += content;
      if (text) continue;
      stdoutBuffer += content;
      let parts = stdoutBuffer.split('\n');
      while (parts.length > 1) {
        let rawOutput = parts.shift()!;
        if (!rawOutput.trim()) continue;
        try {
          const parsed = JSON.parse(rawOutput);
          yield ({ child, rawOutput, parsed });
        } catch {
          console.error('JSON line parsing failed:\n', rawOutput);
        }
      }
      stdoutBuffer = parts[0];
    }

    const finalOutput = stdoutBuffer.trim();
    if (finalOutput.length > 0) {
      try {
        const parsed = JSON.parse(stdoutBuffer);
        yield ({ child, rawOutput: stdoutBuffer, parsed });
      } catch {
        console.error('JSON line parsing failed:\n', stdoutBuffer);
      }
    }

    const processState = await processStatePromise;

    if (processState.spawnError !== null) {
      const data: ScriptExecutionErrorData = {
        scriptPath,
        params: scriptParams,
        exitCode: null,
        stderr,
        stdout,
      };
      throw new ScriptExecutionError(data, `Unable to run script ${path.basename(scriptPath)}: ${processState.spawnError.message}`);
    }

    if (signal.aborted) return;

    if (processState.exitCode !== 0) {
      const data: ScriptExecutionErrorData = {
        scriptPath,
        params: scriptParams,
        exitCode: processState.exitCode,
        stderr,
        stdout,
      };
      throw new ScriptExecutionError(data, buildScriptExecutionMessage(data));
    }
    if (text) yield { child, rawOutput: stdout, parsed: undefined };
  } finally {
    signal.removeEventListener('abort', stopChild);
  }
}

export async function resolveRunners(
  mode: ExtensionMode, root: string, targets: string[], signal: AbortSignal
): Promise<Routes> {
  const script = path.join(getScriptBasePath(), 'execute.sh');
  const args = [mode, 'resolve', '--project-path', root, '--targets', JSON.stringify(targets)];
  let routes: unknown;
  for await (const output of runScript(script, args, signal)) {
    routes = output.parsed;
  }
  signal.throwIfAborted();

  // Missing or malformed output is an evaluation error, never a fallback.
  if (!routes || typeof routes !== 'object' || !targets.every(target => {
    const value = (routes as Record<string, unknown>)[target];
    return value === 'run' || value === 'develop' || value === null;
  })) {
    throw new Error(`Invalid Nix target lookup for ${root}`);
  }
  return routes as Routes;
}

export async function* runSuiteScript(
  mode: ExtensionMode, root: string, packageName: string, suiteName: string,
  command: SuiteCommand, signal: AbortSignal,
  run?: { rounds: number | null; testIds?: string[] },
): AsyncGenerator<ScriptOutput> {
  const script = path.join(getScriptBasePath(), `${mode}-${run ? 'run' : 'list'}.sh`);
  const params = ['--project-path', root, '--package', packageName, '--suite', suiteName, '--runner', command.runner];
  if (command.runner === 'develop') {
    if (command.projectFile) params.push('--project-file', command.projectFile);
    if (command.packageDir) params.push('--package-dir', command.packageDir);
  }
  if (run && run.rounds !== null) params.push('--round', String(run.rounds));
  if (command.tasty) {
    params.push('--reporter', 'tasty');
    if (run?.testIds) params.push('--pattern', command.tasty.pattern(run.testIds));
  } else if (run?.testIds?.length) {
    params.push('--test-id', run.testIds.join(','));
  }
  yield* runScript(script, params, signal, !!command.tasty);
}
