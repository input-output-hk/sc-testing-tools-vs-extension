import { resolveRunners, type Runner, type Routes, type SuiteCommand } from '../utils/runScript';
import { PlainTasty } from './plainTasty';
import type { ParsedCabalPackage } from './prefetch/discover';

type CabalLocation = Pick<SuiteCommand, 'projectFile' | 'packageDir' | 'tasty'>;
type WorkspacePlan = {
  targets: Map<string, CabalLocation>;
  routes: Map<ExtensionMode, Promise<Routes>>;
};

// The RPC server owns this cache for one extension session. Discovery records
// the Cabal targets only. The first queued job resolves all of them together.
export class SuiteRunners {
  private workspaces = new Map<string, WorkspacePlan>();
  private failed = new Set<Promise<Routes>>();

  constructor(private probe = resolveRunners) {}

  register(root: string, packages: ParsedCabalPackage[]): void {
    const previous = this.workspaces.get(root);
    const targets = new Map<string, CabalLocation>();
    for (const pkg of packages) {
      for (const suite of pkg.suites) {
        if (suite.entryPoint !== 'STREAMING' && suite.entryPoint !== 'upstream') continue;
        const name = `${pkg.name}:test:${suite.name}`;
        targets.set(name, {
          tasty: suite.entryPoint === 'upstream' ? previous?.targets.get(name)?.tasty ?? new PlainTasty() : undefined,
          projectFile: pkg.projectFile === 'cabal.project' ? undefined : pkg.projectFile,
          packageDir: pkg.projectFile ? undefined : pkg.packageDir,
        });
      }
    }

    // Saving a Haskell file causes a rescan. Reuse the lookup if the set
    // of runnable targets still matches. Cabal locations always come from this scan.
    const reuse = previous && previous.targets.size === targets.size
      && [...targets.keys()].every(name => previous.targets.has(name));
    this.workspaces.set(root, { targets, routes: reuse ? previous.routes : new Map() });
  }

  retain(workspaces: Workspace[]): void {
    const roots = new Set(workspaces.map(workspace => workspace.path));
    for (const root of this.workspaces.keys()) {
      if (!roots.has(root)) this.workspaces.delete(root);
    }
  }

  invalidate(root: string): void {
    this.workspaces.get(root)?.routes.clear();
  }

  // A refresh queues one job per suite. Share failures within that queue too,
  // then let the next user action retry a failed lookup.
  finishBatch(): void {
    if (!this.failed.size) return;
    for (const { routes } of this.workspaces.values()) {
      for (const [mode, lookup] of routes) {
        if (this.failed.has(lookup)) routes.delete(mode);
      }
    }
    this.failed.clear();
  }

  async command(mode: ExtensionMode, root: string, pkg: string, suite: string, signal: AbortSignal): Promise<SuiteCommand> {
    const target = `${pkg}:test:${suite}`;
    const plan = this.workspaces.get(root);
    const location = plan?.targets.get(target);
    if (!plan || !location) throw new Error(`No runnable suite ${target} in ${root}. Refresh the test tree.`);

    let pending = plan.routes.get(mode);
    if (!pending) {
      pending = this.probe(mode, root, [...plan.targets.keys()], signal);
      plan.routes.set(mode, pending);
    }

    let runner: Runner | null;
    try {
      runner = (await pending)[target];
    } catch (error) {
      this.failed.add(pending);
      throw error;
    }
    if (!runner) {
      throw new Error(`The flake in ${root} exposes neither ${target} nor a default development shell for this system.`);
    }
    return { runner, ...location };
  }
}
