import * as vscode from "vscode";
import { WorkspaceIndexer } from "../indexer/workspaceIndexer";

export class ContextTreeProvider implements vscode.TreeDataProvider<ContextItem> {
  private _onDidChangeTreeData = new vscode.EventEmitter<ContextItem | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(private indexer: WorkspaceIndexer) {}

  refresh(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(element: ContextItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: ContextItem): ContextItem[] {
    if (element) return element.children || [];

    const files = this.indexer.getAllFiles();
    const packages = this.indexer.getAllPackages();
    const symbols = this.indexer.getExportedSymbols();

    const items: ContextItem[] = [];

    // Summary
    const summary = new ContextItem(
      `Index: ${files.length} files, ${packages.length} packages, ${symbols.length} exports`,
      vscode.TreeItemCollapsibleState.None,
      "info"
    );
    items.push(summary);

    // Packages section
    const pkgSection = new ContextItem(
      `Packages (${packages.length})`,
      vscode.TreeItemCollapsibleState.Collapsed,
      "section"
    );
    pkgSection.children = packages.slice(0, 50).map((p) =>
      new ContextItem(`${p.name} @ ${p.version}`, vscode.TreeItemCollapsibleState.None, "package")
    );
    items.push(pkgSection);

    // Exported symbols section
    const symSection = new ContextItem(
      `Exported Symbols (${symbols.length})`,
      vscode.TreeItemCollapsibleState.Collapsed,
      "section"
    );
    symSection.children = symbols.slice(0, 100).map((s) =>
      new ContextItem(
        `${s.name} (${s.kind})`,
        vscode.TreeItemCollapsibleState.None,
        "symbol"
      )
    );
    items.push(symSection);

    // Generate context action
    const genAction = new ContextItem(
      "Generate Grounding Context for AI",
      vscode.TreeItemCollapsibleState.None,
      "action"
    );
    genAction.command = {
      command: "aiGroundcheck.generateContext",
      title: "Generate Context",
    };
    items.push(genAction);

    return items;
  }
}

class ContextItem extends vscode.TreeItem {
  children?: ContextItem[];

  constructor(
    label: string,
    collapsibleState: vscode.TreeItemCollapsibleState,
    type: "info" | "section" | "package" | "symbol" | "action"
  ) {
    super(label, collapsibleState);

    switch (type) {
      case "info":
        this.iconPath = new vscode.ThemeIcon("database");
        break;
      case "section":
        this.iconPath = new vscode.ThemeIcon("folder");
        break;
      case "package":
        this.iconPath = new vscode.ThemeIcon("package");
        break;
      case "symbol":
        this.iconPath = new vscode.ThemeIcon("symbol-method");
        break;
      case "action":
        this.iconPath = new vscode.ThemeIcon("sparkle");
        break;
    }
  }
}
