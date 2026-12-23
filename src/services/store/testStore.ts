import * as vscode from 'vscode';
import { createHash } from 'node:crypto';
import { queue } from 'async';
import { BehaviorSubject, Subject, concatMap, debounceTime, from } from 'rxjs';

import RpcClient from '../rpcClient';
import Database from '../database';
import History from '../history';
import { PbtContext } from '../../extension';
import {
  renderCoverageForEditor,
  clearCoverageForEditor,
  buildCoverageTree,
  updateCoverageTree
} from '../../utils/coverage';

import type { QueueObject } from 'async';

const TEST_TREE_REFRESH_DEBOUNCE_MS = 1000;

export default class TestStore {
  private context: PbtContext = {} as PbtContext;
  private database: Database;
  private history: History;
  private rpcClient: RpcClient;
  private eventQueue: QueueObject<TestEvent>;
  private testTreeRefreshQueue = new Subject<void>();

  private isPrefetched: boolean = false;
  private workspaces: Map<string, string>;
  private testJob: BehaviorSubject<TestJob | null>;
  private coverageTree: CoverageTree | null = null;
  private coverageOpenState: Record<string, boolean> = {};
  private testOpenState: Record<string, boolean> = {};

  constructor(context: vscode.ExtensionContext) {
    this.rpcClient = new RpcClient(context);
    this.database = new Database();
    this.history = new History();
    this.eventQueue = queue<TestEvent>(this.handleTestEvent.bind(this), 1);
    this.testJob = new BehaviorSubject<TestJob | null>(null);

    this.workspaces = new Map(
      vscode.workspace.workspaceFolders?.map(folder => [
        this.makeWorkspaceId(folder.uri.fsPath),
        folder.uri.fsPath
      ]) || []
    );
  }

  private makeWorkspaceId(workspacePath: string): string {
    return createHash('sha256').update(workspacePath).digest('hex').slice(0, 8);
  }

  public async initialize(context: PbtContext): Promise<void> {
    this.context = context;

    await this.database.initialize();
    await this.rpcClient.initialize(context);

    this.rpcClient.onTestEvent(event => {
      this.eventQueue.push(event);
    });

    this.setupWorkspaceListener();
    this.setupCoverageListener();
  }

  private async handleTestEvent(event: TestEvent): Promise<void> {
    switch (event.eventType) {
      case 'test-suite-update':
        await this.handleTestSuiteUpdateEvent(event as TestSuiteUpdateEvent);
        break;
      case 'test-update':
        await this.handleTestUpdateEvent(event as TestUpdateEvent);
        break;
      case 'test-context':
        await this.handleTestContextEvent(event as TestContextEvent);
        break;
      case 'test-run-update':
        await this.handleTestRunUpdateEvent(event as TestRunUpdateEvent);
        break;
      case 'test-run-error':
        await this.handleTestRunErrorEvent(event as TestRunErrorEvent);
        break;
    }
  }

  private async handleTestSuiteUpdateEvent(event: TestSuiteUpdateEvent): Promise<void> {
    await this.database.handleTestSuiteUpdateEvent(event);
    await this.history.handleTestSuiteUpdateEvent(event);
  }

  private async handleTestUpdateEvent(event: TestUpdateEvent): Promise<void> {
    await this.database.handleTestUpdateEvent(event);
    const test = await this.database.getTest(event.payload.id);
    await this.history.handleTestUpdateEvent(event, test);
  }

  private async handleTestContextEvent(event: TestContextEvent): Promise<void> {
    await this.database.handleTestContextEvent(event);
    const test = await this.database.getTest(event.payload.context.testId);
    await this.history.handleTestContextEvent(event, test);
  }

  private async handleTestRunUpdateEvent(event: TestRunUpdateEvent): Promise<void> {
    this.updateTestJob(event);
    await this.database.handleTestRunUpdateEvent(event);
    await this.history.handleTestRunUpdateEvent(event);
  }

  private async handleTestRunErrorEvent(event: TestRunErrorEvent): Promise<void> {
    await this.database.handleTestRunErrorEvent(event);
  }

  private setupWorkspaceListener(): void {
    const testTreeRefreshSubscription = this.testTreeRefreshQueue.pipe(
      debounceTime(TEST_TREE_REFRESH_DEBOUNCE_MS),
      concatMap(() => from(this.refreshTestTree()))
    ).subscribe();

    this.context.extension.subscriptions.push({
      dispose: () => {
        testTreeRefreshSubscription.unsubscribe();
        this.testTreeRefreshQueue.complete();
      }
    });

    const files = vscode.workspace.createFileSystemWatcher('**/{*.hs,*.cabal,cabal.project*,*.nix,flake.lock}');
    const onChange = (uri: vscode.Uri) => {
      const workspace = vscode.workspace.getWorkspaceFolder(uri);
      if (!workspace) return;
      const relative = vscode.workspace.asRelativePath(uri, false);
      if (/(^|\/)(dist-newstyle|node_modules|\.git)\//.test(relative)) return;
      if (!relative.endsWith('.hs')) this.rpcClient.invalidateRunners(workspace.uri.fsPath);
      if (!relative.endsWith('.nix') && !relative.endsWith('flake.lock')) this.testTreeRefreshQueue.next();
    };
    this.context.extension.subscriptions.push(files, files.onDidChange(onChange), files.onDidCreate(onChange), files.onDidDelete(onChange));

    vscode.workspace.onDidChangeWorkspaceFolders(event => {
      if (event.added.length === 0 && event.removed.length === 0) return;

      const folders = vscode.workspace.workspaceFolders || [];
      const workspaces = Array.from(this.workspaces.values());
      if (
        folders.length === workspaces.length &&
        folders.every(folder => workspaces.includes(folder.uri.fsPath))) {
        return;
      }

      this.workspaces = new Map(folders.map(folder => [
        this.makeWorkspaceId(folder.uri.fsPath),
        folder.uri.fsPath
      ]));

      this.testTreeRefreshQueue.next();
    }, null, this.context.extension.subscriptions);
  }

  private setupCoverageListener(): void {
    // Render coverage for active document
    vscode.window.onDidChangeActiveTextEditor(editor => {
      if (editor !== undefined) {
        this.database.getCoverageForFile(editor.document.uri.toString()).then(statements => {
          renderCoverageForEditor(editor, statements);
        });
      }
    }, null, this.context.extension.subscriptions);

    // Remove coverage when user edits document
    vscode.workspace.onDidChangeTextDocument(event => {
      const activeEditor = vscode.window.activeTextEditor;
      if (activeEditor && event.document === activeEditor.document) {
        clearCoverageForEditor(activeEditor);
      }
    }, null, this.context.extension.subscriptions);
  }

  private async refreshTestTree(): Promise<void> {
    this.workspaces = new Map(
      vscode.workspace.workspaceFolders?.map(folder => [
        this.makeWorkspaceId(folder.uri.fsPath),
        folder.uri.fsPath
      ]) || []
    );

    const staticTestTree = await this.rpcClient.prefetch({
      workspaces: Array.from(this.workspaces.entries()).map(([id, path]) => ({ id, path }))
    });

    await this.database!.refreshStaticTestTree(staticTestTree);

    this.context.testTreeView.refreshTestTree();
  }

  public async getTestTree(): Promise<TestTree> {
    if (!this.isPrefetched) {
      const staticTestTree = await this.rpcClient.prefetch({
        workspaces: Array.from(this.workspaces.entries()).map(([id, path]) => ({ id, path }))
      });
      for (const packageId of Object.keys(staticTestTree.packages)) {
        this.testOpenState[packageId] = true;
      }
      await this.database!.storeStaticTestTree(staticTestTree);
      this.isPrefetched = true;
    }
    
    return await this.database!.fetchTestTree(this.testOpenState);
  }

  private updateTestJob(event: TestRunUpdateEvent): void {
    this.testJob.next(event.payload.job);
  }

  public updateOpenTestTreeNode(
    isOpen: boolean,
    workspaceId: string,
    packageName: string,
    suiteName?: string,
    path?: Array<string>
  ): void {
    const id = [workspaceId, packageName];
    if (suiteName) id.push(suiteName);
    if (suiteName && path) id.push(...path);
    this.testOpenState[id.join(':')] = isOpen;
  }

  public collapseTestTree(): void {
    for (const key of Object.keys(this.testOpenState)) {
      this.testOpenState[key] = false;
    }
  }

  public updateOpenCoverage(
    isOpen: boolean,
    path: Array<string>
  ): void {
    this.coverageOpenState[path.join(':')] = isOpen;
  }

  public collapseCoverage(): void {
    for (const key of Object.keys(this.coverageOpenState)) {
      this.coverageOpenState[key] = false;
    }
  }

  private async prepareSelection(selection?: RunnableTestId[]): Promise<RunnableTestId[]> {
    const ids = (await this.database.getRunnableIds(selection)).filter(id => this.workspaces.has(id[0]));
    if (!ids.length) return [];

    // Docker can stop after activation. Check it only for an actionable request.
    const { settingStore, dependencyStore } = this.context.store;
    if (settingStore.getSettings().mode === 'docker') await dependencyStore.checkDockerRunning();
    return dependencyStore.getDependencyError().hasError ? [] : ids;
  }

  public async buildTestSuites(selection?: TestSuiteId[]): Promise<void> {
    for (const id of await this.prepareSelection(selection)) {
      if (id.length !== 3) continue;
      const [workspaceId, packageName, suiteName] = id;
      await this.database.handleTestSuiteBuild(id);
      this.rpcClient.testSuiteBuild({
        mode: this.context.store.settingStore.getSettings().mode,
        workspace: { path: this.workspaces.get(workspaceId)!, id: workspaceId },
        packageName,
        suiteName
      });
    }
  }

  public async runTest(selection?: RunnableTestId[]): Promise<void> {
    const testIds = await this.prepareSelection(selection);
    if (!testIds.length) return;
    await this.database.handleTestRun(testIds);
    const testRuns: Map<string, Array<RunnableTestId>> = new Map();
    for (const id of testIds) {
      const [workspaceId] = id;
      if (!testRuns.has(workspaceId)) testRuns.set(workspaceId, []);
      testRuns.get(workspaceId)!.push(id);
    }

    for (const [workspaceId, testIds] of testRuns.entries()) {
      const { mode, rounds } = this.context!.store.settingStore.getSettings();
      this.rpcClient.testRun({
        mode,
        rounds,
        workspace: {
          id: workspaceId,
          path: this.workspaces.get(workspaceId)!
        },
        testIds
      });
    }
  }

  public async stopTestRun(): Promise<void> {
    await this.rpcClient.stopTestRun();
    await this.database!.handleTestRunStop();
    this.testJob.next(null);
  }

  public async clearTestTreeResults(): Promise<void> {
    await this.database!.clearTestTreeResults();
    await this.history.clear();
    this.testJob.next(null);
  }

  public async getTestLocation(testId: TestId): Promise<{ path: string, range: vscode.Range } | undefined> {
    try {
      const packageId: TestPackageId = [testId[0], testId[1]];
      const { packagePath } = await this.database.getPackage(packageId);
      
      const test = await this.database.getTest(testId);
      if (!test.location) return;

      return {
        path: vscode.Uri.joinPath(vscode.Uri.file(packagePath), test.location.uri).fsPath,
        range: new vscode.Range(
          test.location.range.start.line,
          test.location.range.start.character,
          test.location.range.end.line,
          test.location.range.end.character
        )
      };
    } catch (_) {
      return;
    }
  }

  public async getTestResult(testId: TestId): Promise<TestResult> {
    const test = await this.database.getTest(testId);
    const rounds = test.lastRunId ? await this.history.getTestRounds(test.lastRunId, testId) : [];
    return { test, rounds };
  }

  public async getTestRounds(testId: TestId): Promise<Array<TestRound>> {
    const test = await this.database.getTest(testId);
    if (test.lastRunId !== undefined) {
      return await this.history.getTestRounds(test.lastRunId, testId);
    } else {
      return [];
    }
  }

  public async getTestRunsHistory(): Promise<Array<TestRunHistory>> {
    return await this.history.getTestRuns();
  }

  public async getTestRoundsHistory(runId: string, testId: TestId): Promise<Array<TestRound>> {
    return await this.history.getTestRounds(runId, testId);
  }
  
  public async getCoverage(): Promise<CoverageTree> {
    const files = await this.database.getCoverage();
    this.coverageTree = buildCoverageTree(files, this.coverageOpenState);
    return this.coverageTree;
  }

  public async getCoverageForTest(testId: TestId): Promise<CoverageTree> {
    const files = await this.database.getCoverageForTest(testId);
    return buildCoverageTree(files, this.coverageOpenState);
  }

  public onTestJobUpdate(callback: (job: TestJob | null) => void): void {
    this.testJob.subscribe(callback);
  }

  public onTestTreeUpdate(callback: (payload: TestTreeUpdate) => void): void {
    this.database.onTestUpdate(callback);
    this.database.onTestSuiteUpdate(this.testOpenState, callback);
  }

  public onCoverageUpdate(callback: (coverageTree: CoverageTree) => void): void {
    this.database.onCoverageUpdate(async file => {
      if (this.coverageTree === null) {
        this.coverageTree = await this.getCoverage();
      } else {
        updateCoverageTree(this.coverageTree, file, this.coverageOpenState);
      }
      callback(this.coverageTree);
    });
  }
}
