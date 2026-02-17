import * as vscode from "vscode";
import { WorkspaceIndexer } from "./indexer/workspaceIndexer";
import { HallucinationScanner } from "./validators/hallucinationScanner";
import { IssuesTreeProvider } from "./providers/issuesTreeProvider";
import { ContextTreeProvider } from "./providers/contextTreeProvider";
import { ReportPanel } from "./providers/reportPanel";

let indexer: WorkspaceIndexer;
let scanner: HallucinationScanner;
let diagnosticCollection: vscode.DiagnosticCollection;
let statusBarItem: vscode.StatusBarItem;
let issuesProvider: IssuesTreeProvider;

export async function activate(context: vscode.ExtensionContext) {
  console.log("AI Groundcheck activating...");

  diagnosticCollection =
    vscode.languages.createDiagnosticCollection("aiGroundcheck");
  context.subscriptions.push(diagnosticCollection);

  indexer = new WorkspaceIndexer();
  scanner = new HallucinationScanner(indexer, diagnosticCollection);
  issuesProvider = new IssuesTreeProvider(diagnosticCollection);
  const contextProvider = new ContextTreeProvider(indexer);

  // Status bar
  statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100
  );
  statusBarItem.command = "aiGroundcheck.showReport";
  statusBarItem.text = "$(shield) Groundcheck";
  statusBarItem.tooltip = "AI Groundcheck — Click for report";
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  // Tree views
  vscode.window.registerTreeDataProvider(
    "aiGroundcheck.issuesView",
    issuesProvider
  );
  vscode.window.registerTreeDataProvider(
    "aiGroundcheck.contextView",
    contextProvider
  );

  // Build initial index
  await indexer.buildIndex();
  updateStatusBar(0);

  // Commands
  context.subscriptions.push(
    vscode.commands.registerCommand("aiGroundcheck.scanFile", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showWarningMessage("No active file to scan.");
        return;
      }
      statusBarItem.text = "$(sync~spin) Scanning...";
      const count = await scanner.scanDocument(editor.document);
      updateStatusBar(count);
      issuesProvider.refresh();
      vscode.window.showInformationMessage(
        `Groundcheck: Found ${count} potential hallucination(s).`
      );
    }),

    vscode.commands.registerCommand(
      "aiGroundcheck.scanWorkspace",
      async () => {
        statusBarItem.text = "$(sync~spin) Scanning workspace...";
        const count = await scanner.scanWorkspace();
        updateStatusBar(count);
        issuesProvider.refresh();
        vscode.window.showInformationMessage(
          `Groundcheck: Found ${count} potential hallucination(s) across workspace.`
        );
      }
    ),

    vscode.commands.registerCommand("aiGroundcheck.clearDiagnostics", () => {
      diagnosticCollection.clear();
      updateStatusBar(0);
      issuesProvider.refresh();
    }),

    vscode.commands.registerCommand("aiGroundcheck.showReport", () => {
      ReportPanel.createOrShow(context.extensionUri, diagnosticCollection);
    }),

    vscode.commands.registerCommand("aiGroundcheck.rebuildIndex", async () => {
      statusBarItem.text = "$(sync~spin) Rebuilding index...";
      await indexer.buildIndex();
      statusBarItem.text = "$(shield) Groundcheck";
      vscode.window.showInformationMessage(
        "Groundcheck: Workspace index rebuilt."
      );
      contextProvider.refresh();
    }),

    vscode.commands.registerCommand(
      "aiGroundcheck.generateContext",
      async () => {
        const context = indexer.generateGroundingContext();
        const doc = await vscode.workspace.openTextDocument({
          content: context,
          language: "markdown",
        });
        await vscode.window.showTextDocument(doc);
      }
    )
  );

  // On-save scanning
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument(async (doc) => {
      const config = vscode.workspace.getConfiguration("aiGroundcheck");
      if (config.get<boolean>("enableOnSave", true)) {
        const count = await scanner.scanDocument(doc);
        updateStatusBar(getTotalDiagnosticCount());
        issuesProvider.refresh();
      }
    })
  );

  // On-change scanning (debounced)
  let changeTimer: ReturnType<typeof setTimeout> | undefined;
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => {
      const config = vscode.workspace.getConfiguration("aiGroundcheck");
      if (config.get<boolean>("enableOnChange", false)) {
        if (changeTimer) clearTimeout(changeTimer);
        changeTimer = setTimeout(async () => {
          await scanner.scanDocument(e.document);
          updateStatusBar(getTotalDiagnosticCount());
          issuesProvider.refresh();
        }, 1500);
      }
    })
  );

  // Watch for file changes to update index
  const watcher = vscode.workspace.createFileSystemWatcher("**/*");
  watcher.onDidCreate(() => indexer.buildIndex());
  watcher.onDidDelete(() => indexer.buildIndex());
  context.subscriptions.push(watcher);

  console.log("AI Groundcheck activated.");
}

function getTotalDiagnosticCount(): number {
  let total = 0;
  diagnosticCollection.forEach((uri, diags) => {
    total += diags.length;
  });
  return total;
}

function updateStatusBar(issueCount: number) {
  if (issueCount === 0) {
    statusBarItem.text = "$(shield) Groundcheck ✓";
    statusBarItem.backgroundColor = undefined;
  } else {
    statusBarItem.text = `$(warning) Groundcheck: ${issueCount} issue(s)`;
    statusBarItem.backgroundColor = new vscode.ThemeColor(
      "statusBarItem.warningBackground"
    );
  }
}

export function deactivate() {
  diagnosticCollection?.dispose();
}
