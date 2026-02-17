import * as vscode from "vscode";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export class ReportPanel {
  public static currentPanel: ReportPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];

  public static createOrShow(
    extensionUri: vscode.Uri,
    diagnosticCollection: vscode.DiagnosticCollection
  ) {
    const column = vscode.window.activeTextEditor
      ? vscode.window.activeTextEditor.viewColumn
      : undefined;

    if (ReportPanel.currentPanel) {
      ReportPanel.currentPanel.panel.reveal(column);
      ReportPanel.currentPanel.update(diagnosticCollection);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      "aiGroundcheckReport",
      "AI Groundcheck Report",
      column || vscode.ViewColumn.One,
      { enableScripts: true }
    );

    ReportPanel.currentPanel = new ReportPanel(panel, diagnosticCollection);
  }

  private constructor(
    panel: vscode.WebviewPanel,
    diagnosticCollection: vscode.DiagnosticCollection
  ) {
    this.panel = panel;
    this.update(diagnosticCollection);
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
  }

  public update(diagnosticCollection: vscode.DiagnosticCollection) {
    this.panel.webview.html = this.getHtml(diagnosticCollection);
  }

  private dispose() {
    ReportPanel.currentPanel = undefined;
    this.panel.dispose();
    while (this.disposables.length) {
      const d = this.disposables.pop();
      if (d) d.dispose();
    }
  }

  private getHtml(diagnosticCollection: vscode.DiagnosticCollection): string {
    const issues: { file: string; line: number; message: string; type: string }[] = [];

    diagnosticCollection.forEach((uri, diagnostics) => {
      const file = vscode.workspace.asRelativePath(uri);
      for (const d of diagnostics) {
        issues.push({
          file,
          line: d.range.start.line + 1,
          message: d.message,
          type: String(d.code || "unknown"),
        });
      }
    });

    const typeCounts: Record<string, number> = {};
    for (const issue of issues) {
      typeCounts[issue.type] = (typeCounts[issue.type] || 0) + 1;
    }

    const typeLabels: Record<string, string> = {
      "phantom-import": "Phantom Imports",
      "phantom-symbol": "Phantom Symbols",
      "phantom-file": "Phantom Files",
      "phantom-package": "Phantom Packages",
      "phantom-api": "Phantom APIs",
      "suspicious-pattern": "Suspicious Patterns",
    };

    const summaryCards = Object.entries(typeCounts)
      .map(([type, count]) => {
        const label = typeLabels[type] || type;
        return `<div class="card"><div class="card-count">${count}</div><div class="card-label">${label}</div></div>`;
      })
      .join("");

    const issueRows = issues
      .map(
        (i) =>
          `<tr>
            <td><span class="badge ${i.type}">${typeLabels[i.type] || i.type}</span></td>
            <td><code>${escapeHtml(i.file)}:${i.line}</code></td>
            <td>${escapeHtml(i.message)}</td>
          </tr>`
      )
      .join("");

    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>AI Groundcheck Report</title>
  <style>
    body {
      font-family: var(--vscode-font-family);
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      padding: 20px;
      line-height: 1.6;
    }
    h1 { font-size: 1.4em; margin-bottom: 4px; }
    .subtitle { color: var(--vscode-descriptionForeground); margin-bottom: 20px; }
    .summary { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 24px; }
    .card {
      background: var(--vscode-editor-inactiveSelectionBackground);
      border: 1px solid var(--vscode-widget-border, #444);
      border-radius: 8px;
      padding: 14px 18px;
      min-width: 110px;
      text-align: center;
    }
    .card-count { font-size: 2em; font-weight: bold; color: var(--vscode-editorWarning-foreground); }
    .card-label { font-size: 0.85em; color: var(--vscode-descriptionForeground); margin-top: 4px; }
    table { width: 100%; border-collapse: collapse; }
    th, td { padding: 8px 10px; text-align: left; border-bottom: 1px solid var(--vscode-widget-border, #333); }
    th { color: var(--vscode-descriptionForeground); font-weight: 600; font-size: 0.85em; text-transform: uppercase; }
    code { background: var(--vscode-textCodeBlock-background); padding: 2px 5px; border-radius: 3px; font-size: 0.9em; }
    .badge {
      display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 0.75em; font-weight: 600;
      background: var(--vscode-editorWarning-foreground); color: var(--vscode-editor-background);
    }
    .badge.phantom-file { background: #e06c75; }
    .badge.phantom-package { background: #d19a66; }
    .badge.phantom-symbol { background: #c678dd; }
    .badge.phantom-api { background: #e5c07b; color: #282c34; }
    .badge.suspicious-pattern { background: #56b6c2; color: #282c34; }
    .empty { text-align: center; padding: 40px; color: var(--vscode-descriptionForeground); }
    .empty-icon { font-size: 3em; margin-bottom: 10px; }
  </style>
</head>
<body>
  <h1>AI Groundcheck Report</h1>
  <p class="subtitle">Hallucination analysis of your workspace</p>

  ${issues.length === 0
    ? `<div class="empty">
        <div class="empty-icon">&#10003;</div>
        <p>No hallucination issues detected. Your codebase looks clean!</p>
        <p style="font-size:0.85em">Run "AI Groundcheck: Scan Workspace" to check all files.</p>
      </div>`
    : `<div class="summary">${summaryCards}</div>
      <table>
        <thead><tr><th>Type</th><th>Location</th><th>Issue</th></tr></thead>
        <tbody>${issueRows}</tbody>
      </table>`
  }
</body>
</html>`;
  }
}
