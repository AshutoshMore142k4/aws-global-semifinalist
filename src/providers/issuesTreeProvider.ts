import * as vscode from "vscode";

export class IssuesTreeProvider implements vscode.TreeDataProvider<IssueItem> {
  private _onDidChangeTreeData = new vscode.EventEmitter<IssueItem | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(private diagnosticCollection: vscode.DiagnosticCollection) {}

  refresh(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(element: IssueItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: IssueItem): IssueItem[] {
    if (element) {
      // Children of a file node = its diagnostics
      return element.children || [];
    }

    // Top level = files with issues
    const fileMap = new Map<string, vscode.Diagnostic[]>();
    this.diagnosticCollection.forEach((uri, diagnostics) => {
      if (diagnostics.length > 0) {
        fileMap.set(uri.fsPath, [...diagnostics]);
      }
    });

    if (fileMap.size === 0) {
      return [
        new IssueItem(
          "No hallucination issues detected",
          vscode.TreeItemCollapsibleState.None,
          "info"
        ),
      ];
    }

    const items: IssueItem[] = [];
    for (const [filePath, diagnostics] of fileMap) {
      const fileName = vscode.workspace.asRelativePath(filePath);
      const fileItem = new IssueItem(
        `${fileName} (${diagnostics.length})`,
        vscode.TreeItemCollapsibleState.Expanded,
        "file"
      );

      fileItem.children = diagnostics.map((d) => {
        const item = new IssueItem(
          `L${d.range.start.line + 1}: ${d.message}`,
          vscode.TreeItemCollapsibleState.None,
          "issue"
        );
        item.command = {
          command: "vscode.open",
          title: "Go to issue",
          arguments: [
            vscode.Uri.file(filePath),
            { selection: d.range },
          ],
        };
        item.tooltip = d.message;
        if (d.code) {
          item.description = String(d.code);
        }
        return item;
      });

      items.push(fileItem);
    }

    return items;
  }
}

class IssueItem extends vscode.TreeItem {
  children?: IssueItem[];

  constructor(
    label: string,
    collapsibleState: vscode.TreeItemCollapsibleState,
    type: "file" | "issue" | "info"
  ) {
    super(label, collapsibleState);

    switch (type) {
      case "file":
        this.iconPath = new vscode.ThemeIcon("file-code");
        break;
      case "issue":
        this.iconPath = new vscode.ThemeIcon("warning", new vscode.ThemeColor("editorWarning.foreground"));
        break;
      case "info":
        this.iconPath = new vscode.ThemeIcon("check", new vscode.ThemeColor("testing.iconPassed"));
        break;
    }
  }
}
