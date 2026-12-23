import * as vscode from 'vscode';
import { GenericWebviewViewProvider } from '../utils/webview';

import type { PbtContext } from '../extension';

export default class TestTreeView {
  private context: PbtContext;
  private webview: vscode.Webview | null = null;

  constructor() {
    this.context = {} as PbtContext;
  }

  public activate(context: PbtContext) {
    this.context = context;
    const provider = new GenericWebviewViewProvider(context.extension.extensionUri, 'testTree', this.onWebviewResolved.bind(this));
    const disposable = vscode.window.registerWebviewViewProvider('pbt-test-tree', provider);
    context.extension.subscriptions.push(disposable);

    const buildAllTestSuitesCommand = vscode.commands.registerCommand('pbt-extension.buildAllTestSuites', () => context.store.testStore.buildTestSuites());
    context.extension.subscriptions.push(buildAllTestSuitesCommand);

    const runAllTestsCommand = vscode.commands.registerCommand('pbt-extension.runAllTests', () => context.store.testStore.runTest());
    context.extension.subscriptions.push(runAllTestsCommand);

    const stopTestRunCommand = vscode.commands.registerCommand('pbt-extension.stopTestRun', this.stopTestRun.bind(this));
    context.extension.subscriptions.push(stopTestRunCommand);

    const showOutputCommand = vscode.commands.registerCommand('pbt-extension.showOutput', this.showOutput.bind(this));
    context.extension.subscriptions.push(showOutputCommand);

    const collapseAllTestsCommand = vscode.commands.registerCommand('pbt-extension.collapseAllTests', this.collapseAllTests.bind(this));
    context.extension.subscriptions.push(collapseAllTestsCommand);

    const clearAllTestsResultsCommand = vscode.commands.registerCommand('pbt-extension.clearAllTestsResults', this.clearAllTestsResults.bind(this));
    context.extension.subscriptions.push(clearAllTestsResultsCommand);

    const sortTestsByLocationCommand = vscode.commands.registerCommand('pbt-extension.sortTestsByLocation', this.sortTestsByLocation.bind(this));
    context.extension.subscriptions.push(sortTestsByLocationCommand);

    const sortTestsByStatusCommand = vscode.commands.registerCommand('pbt-extension.sortTestsByStatus', this.sortTestsByStatus.bind(this));
    context.extension.subscriptions.push(sortTestsByStatusCommand);

    vscode.commands.executeCommand('setContext', 'pbt.activeTestRun', false);
  }

  public refreshTestTree(): void {
    if (this.webview) {
      this.checkWorkspaceAndFetchTestTree();
    }
  }

  private onWebviewResolved(webview: vscode.Webview): void {
    this.webview = webview;

    this.context.store.testStore.onTestJobUpdate(this.sendTestJobUpdate.bind(this));
    this.context.store.testStore.onTestTreeUpdate(this.sendTestTreeUpdate.bind(this));

    this.webview.onDidReceiveMessage(
      (message: WebviewToExtensionMessage) => {
        switch (message.type) {
          case 'webview-ready':
            // surface the dependency check here too, so it's shown as soon as the extension
            // container is open even if the user leaves the Test Run Configuration view collapsed
            this.context.testConfigurationView.surfaceDependencyStatus();
            this.checkWorkspaceAndFetchTestTree();
            break;
          case 'test-tree-fetch':
            this.checkWorkspaceAndFetchTestTree();
            break;
          case 'test-tree-open-folder':
            this.openFolder();
            break;
          case 'test-tree-run':
            this.context.store.testStore.runTest(message.payload.testIds);
            break;
          case 'test-tree-build-suite':
            this.context.store.testStore.buildTestSuites([message.payload.suiteId]);
            break;
          case 'test-tree-open-results':
            this.openTestResults(message.payload.testId);
            break;
          case 'test-tree-show-coverage':
            this.context.testCoverageView.showTestCoverage(message.payload.testId, message.payload.testName, message.payload.group);
            break;
          case 'test-tree-show-location':
            this.showTestLocation(message.payload.testId);
            break;
          case 'test-tree-update-open-state':
            this.updateTestTreeOpenState(message.payload);
            break;
        }
      },
      undefined,
      this.context.extension.subscriptions
    );
  }

  // Shared guard used both on initial load and on a manual refresh (e.g. from
  // ErrorView's retry button): only attempt to fetch test packages if a workspace
  // folder is actually open.
  private checkWorkspaceAndFetchTestTree(): void {
    if (vscode.workspace.workspaceFolders?.length) {
      this.fetchTestTree();
    } else {
      this.noFoldersDetected();
    }
  }

  private fetchTestTree(): void {
    this.context.store.testStore.getTestTree().then((testTree: TestTree) => {
      this.sendTestTreeToWebview(testTree);
    });
  }

  private sendTestTreeToWebview(testTree: TestTree): void {
    const hasStreamingSuites = Object.values(testTree.packages).some(pkg =>
      Object.values(pkg.suites).some(suite => suite.supportsStreaming)
    );
    vscode.commands.executeCommand('setContext', 'pbt.hasStreamingSuites', hasStreamingSuites);
    if (this.webview !== null) {
      this.webview.postMessage({ type: 'test-tree', payload: { testTree } } as ExtensionToWebviewMessage);
    }
  }

  private sendTestTreeErrorToWebview(): void {
    if (this.webview !== null) {
      this.webview.postMessage({ type: 'test-tree-error' } as ExtensionToWebviewMessage);
    }
  }

  private noFoldersDetected(): void {
    vscode.commands.executeCommand('setContext', 'pbt.hasStreamingSuites', false);
    if (this.webview !== null) {
      this.webview.postMessage({ type: 'status-empty-workspaces' } as ExtensionToWebviewMessage);
    }
  }

  private openFolder(): void {
    vscode.commands.executeCommand('vscode.openFolder');
  }

  private async stopTestRun(): Promise<void> {
    await this.context.store.testStore.stopTestRun();
  }

  private showOutput(): void {
    this.context.outputChannel.show();
  }

  private collapseAllTests(): void {
    this.context.store.testStore.collapseTestTree();
    this.fetchTestTree();
  }

  private async clearAllTestsResults(): Promise<void> {
    await this.context.store.testStore.clearTestTreeResults();
    this.fetchTestTree();
  }

  private sortTestsByLocation(): void {
    this.sendSortToWebview('location');
  }

  private sortTestsByStatus(): void {
    this.sendSortToWebview('status');
  }

  private sendSortToWebview(sortBy: SortBy): void {
    if (this.webview !== null) {
      this.webview.postMessage({ type: 'test-tree-set-sort', payload: { sortBy } } as ExtensionToWebviewMessage);
    }
  }

  private openTestResults(testId: TestId): void {
    this.context.testResultView.open(testId);
  }

  private async showTestLocation(testId: TestId): Promise<void> {
    const location = await this.context.store.testStore.getTestLocation(testId);
    if (location !== undefined) {
      const document = await vscode.workspace.openTextDocument(location.path);
      const editor = await vscode.window.showTextDocument(document);
      editor.selection = new vscode.Selection(location.range.start, location.range.end);
      editor.revealRange(location.range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
  }

  private updateTestTreeOpenState({ isOpen, workspaceId, packageName, suiteName, path }: TestTreeUpdateOpenState): void {
    this.context.store.testStore.updateOpenTestTreeNode(
      isOpen, workspaceId, packageName, suiteName, path
    );
  }

  private sendTestJobUpdate(job: TestJob | null): void {
    const notActiveTestRun = job === null || job.isLast && job.status !== 'running' && job.status !== 'waiting';
    vscode.commands.executeCommand('setContext', 'pbt.activeTestRun', !notActiveTestRun);

    if (this.webview !== null) {
      this.webview.postMessage({ type: 'test-tree-test-run-update', payload: { job } } as ExtensionToWebviewMessage);
    }
  }

  private sendTestTreeUpdate(payload: TestTreeUpdate): void {
    if (this.webview !== null) {
      this.webview.postMessage({ type: 'test-tree-update', payload } as ExtensionToWebviewMessage);
    }
  }
}