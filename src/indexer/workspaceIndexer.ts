import * as vscode from "vscode";
import * as path from "path";
import fg from "fast-glob";

export interface SymbolEntry {
  name: string;
  kind: "function" | "class" | "variable" | "type" | "interface" | "enum" | "method" | "property" | "module";
  filePath: string;
  exported: boolean;
  line: number;
}

export interface FileEntry {
  relativePath: string;
  absolutePath: string;
  language: string;
  exports: string[];
}

export interface PackageEntry {
  name: string;
  version: string;
}

export class WorkspaceIndexer {
  private symbols: Map<string, SymbolEntry[]> = new Map();
  private files: Map<string, FileEntry> = new Map();
  private packages: Map<string, PackageEntry> = new Map();
  private workspaceRoot: string = "";

  async buildIndex(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) return;

    this.workspaceRoot = folders[0].uri.fsPath;
    this.symbols.clear();
    this.files.clear();
    this.packages.clear();

    await Promise.all([
      this.indexFiles(),
      this.indexPackages(),
    ]);

    await this.indexSymbols();
  }

  private async indexFiles(): Promise<void> {
    const config = vscode.workspace.getConfiguration("aiGroundcheck");
    const ignoredPaths = config.get<string[]>("ignoredPaths", [
      "node_modules", ".git", "dist", "build", ".next",
    ]);

    const ignorePatterns = ignoredPaths.map((p) => `**/${p}/**`);

    const filePaths = await fg("**/*.*", {
      cwd: this.workspaceRoot,
      ignore: ignorePatterns,
      absolute: true,
      onlyFiles: true,
      followSymbolicLinks: false,
    });

    for (const absPath of filePaths) {
      const relPath = path.relative(this.workspaceRoot, absPath);
      const ext = path.extname(absPath);
      const lang = extToLanguage(ext);

      const entry: FileEntry = {
        relativePath: relPath,
        absolutePath: absPath,
        language: lang,
        exports: [],
      };

      this.files.set(relPath, entry);
      // Also index without extension for import resolution
      const withoutExt = relPath.replace(/\.(ts|tsx|js|jsx|mjs|cjs)$/, "");
      if (withoutExt !== relPath) {
        this.files.set(withoutExt, entry);
      }
    }
  }

  private async indexPackages(): Promise<void> {
    try {
      const pkgFiles = await vscode.workspace.findFiles("**/package.json", "**/node_modules/**", 5);
      for (const uri of pkgFiles) {
        const doc = await vscode.workspace.openTextDocument(uri);
        const pkg = JSON.parse(doc.getText());
        const allDeps = {
          ...pkg.dependencies,
          ...pkg.devDependencies,
          ...pkg.peerDependencies,
        };
        for (const [name, version] of Object.entries(allDeps)) {
          this.packages.set(name, { name, version: String(version) });
        }
      }
    } catch {
      // Ignore parse errors
    }

    // Also check for pyproject.toml, requirements.txt, go.mod, Cargo.toml
    await this.indexPythonPackages();
    await this.indexGoModules();
    await this.indexRustCrates();
  }

  private async indexPythonPackages(): Promise<void> {
    try {
      const reqFiles = await vscode.workspace.findFiles("**/requirements*.txt", "**/node_modules/**", 3);
      for (const uri of reqFiles) {
        const doc = await vscode.workspace.openTextDocument(uri);
        const lines = doc.getText().split("\n");
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith("#")) continue;
          const match = trimmed.match(/^([a-zA-Z0-9_-]+)/);
          if (match) {
            this.packages.set(match[1], { name: match[1], version: "*" });
          }
        }
      }
    } catch { /* ignore */ }
  }

  private async indexGoModules(): Promise<void> {
    try {
      const goModFiles = await vscode.workspace.findFiles("**/go.mod", "**/vendor/**", 3);
      for (const uri of goModFiles) {
        const doc = await vscode.workspace.openTextDocument(uri);
        const text = doc.getText();
        const requireBlock = text.match(/require\s*\(([\s\S]*?)\)/);
        if (requireBlock) {
          const lines = requireBlock[1].split("\n");
          for (const line of lines) {
            const match = line.trim().match(/^(\S+)/);
            if (match && !match[1].startsWith("//")) {
              this.packages.set(match[1], { name: match[1], version: "*" });
            }
          }
        }
      }
    } catch { /* ignore */ }
  }

  private async indexRustCrates(): Promise<void> {
    try {
      const cargoFiles = await vscode.workspace.findFiles("**/Cargo.toml", "**/target/**", 3);
      for (const uri of cargoFiles) {
        const doc = await vscode.workspace.openTextDocument(uri);
        const text = doc.getText();
        const depSection = text.match(/\[dependencies\]([\s\S]*?)(\[|$)/);
        if (depSection) {
          const lines = depSection[1].split("\n");
          for (const line of lines) {
            const match = line.trim().match(/^([a-zA-Z0-9_-]+)\s*=/);
            if (match) {
              this.packages.set(match[1], { name: match[1], version: "*" });
            }
          }
        }
      }
    } catch { /* ignore */ }
  }

  private async indexSymbols(): Promise<void> {
    // Parse exports from TypeScript/JavaScript files
    for (const [, entry] of this.files) {
      if (!["typescript", "typescriptreact", "javascript", "javascriptreact"].includes(entry.language)) {
        continue;
      }

      try {
        const uri = vscode.Uri.file(entry.absolutePath);
        const doc = await vscode.workspace.openTextDocument(uri);
        const text = doc.getText();
        this.extractExports(text, entry);
      } catch {
        // Skip files that can't be opened
      }
    }
  }

  private extractExports(text: string, file: FileEntry): void {
    const lines = text.split("\n");

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // export function/const/class/type/interface/enum
      const exportMatch = line.match(
        /export\s+(?:default\s+)?(?:async\s+)?(function|const|let|var|class|type|interface|enum)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)/
      );
      if (exportMatch) {
        const kind = mapKeywordToKind(exportMatch[1]);
        const name = exportMatch[2];
        file.exports.push(name);
        this.addSymbol({
          name,
          kind,
          filePath: file.relativePath,
          exported: true,
          line: i + 1,
        });
        continue;
      }

      // export default
      const defaultExportMatch = line.match(
        /export\s+default\s+([a-zA-Z_$][a-zA-Z0-9_$]*)/
      );
      if (defaultExportMatch) {
        const name = defaultExportMatch[1];
        file.exports.push(name);
        this.addSymbol({
          name,
          kind: "variable",
          filePath: file.relativePath,
          exported: true,
          line: i + 1,
        });
        continue;
      }

      // export { ... }
      const namedExportMatch = line.match(/export\s*\{([^}]+)\}/);
      if (namedExportMatch) {
        const names = namedExportMatch[1].split(",").map((n) => {
          const parts = n.trim().split(/\s+as\s+/);
          return parts[parts.length - 1].trim();
        });
        for (const name of names) {
          if (name) {
            file.exports.push(name);
            this.addSymbol({
              name,
              kind: "variable",
              filePath: file.relativePath,
              exported: true,
              line: i + 1,
            });
          }
        }
      }

      // Non-exported top-level declarations
      const declMatch = line.match(
        /^(?:async\s+)?(function|const|let|var|class|type|interface|enum)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)/
      );
      if (declMatch && !line.includes("export")) {
        this.addSymbol({
          name: declMatch[2],
          kind: mapKeywordToKind(declMatch[1]),
          filePath: file.relativePath,
          exported: false,
          line: i + 1,
        });
      }
    }
  }

  private addSymbol(entry: SymbolEntry): void {
    const existing = this.symbols.get(entry.name) || [];
    existing.push(entry);
    this.symbols.set(entry.name, existing);
  }

  // --- Public query API ---

  hasFile(relativePath: string): boolean {
    // Check with and without leading ./
    const normalized = relativePath.replace(/^\.\//, "");
    return this.files.has(normalized) || this.files.has(relativePath);
  }

  hasPackage(name: string): boolean {
    // Check exact match and scoped packages
    if (this.packages.has(name)) return true;
    // For subpath imports like "lodash/merge", check the base package
    const basePkg = name.split("/").slice(0, name.startsWith("@") ? 2 : 1).join("/");
    return this.packages.has(basePkg);
  }

  hasSymbol(name: string): boolean {
    return this.symbols.has(name);
  }

  hasExportedSymbol(name: string, fromFile?: string): boolean {
    const entries = this.symbols.get(name);
    if (!entries) return false;
    if (!fromFile) return entries.some((e) => e.exported);
    const normalizedFrom = fromFile.replace(/^\.\//, "").replace(/\.(ts|tsx|js|jsx|mjs|cjs)$/, "");
    return entries.some(
      (e) => e.exported && e.filePath.replace(/\.(ts|tsx|js|jsx|mjs|cjs)$/, "").endsWith(normalizedFrom)
    );
  }

  getSymbol(name: string): SymbolEntry[] {
    return this.symbols.get(name) || [];
  }

  getFile(relativePath: string): FileEntry | undefined {
    const normalized = relativePath.replace(/^\.\//, "");
    return this.files.get(normalized) || this.files.get(relativePath);
  }

  getAllFiles(): FileEntry[] {
    // Deduplicate (since we store with/without extension)
    const seen = new Set<string>();
    const result: FileEntry[] = [];
    for (const entry of this.files.values()) {
      if (!seen.has(entry.absolutePath)) {
        seen.add(entry.absolutePath);
        result.push(entry);
      }
    }
    return result;
  }

  getAllPackages(): PackageEntry[] {
    return Array.from(this.packages.values());
  }

  getAllSymbols(): SymbolEntry[] {
    const all: SymbolEntry[] = [];
    for (const entries of this.symbols.values()) {
      all.push(...entries);
    }
    return all;
  }

  getExportedSymbols(): SymbolEntry[] {
    return this.getAllSymbols().filter((s) => s.exported);
  }

  getWorkspaceRoot(): string {
    return this.workspaceRoot;
  }

  /**
   * Generate a grounding context document that AI agents can use
   * to avoid hallucinating about the codebase.
   */
  generateGroundingContext(): string {
    const lines: string[] = [
      "# Codebase Grounding Context",
      "",
      "Use this document to ground your responses. Only reference files, symbols, and packages listed below.",
      "",
      "## Project Files",
      "",
    ];

    const allFiles = this.getAllFiles();
    const sourceFiles = allFiles.filter((f) =>
      ["typescript", "typescriptreact", "javascript", "javascriptreact", "python", "go", "rust", "java"].includes(f.language)
    );

    for (const f of sourceFiles.slice(0, 200)) {
      const exports = f.exports.length > 0 ? ` (exports: ${f.exports.join(", ")})` : "";
      lines.push(`- \`${f.relativePath}\`${exports}`);
    }

    lines.push("", "## Installed Packages", "");
    for (const pkg of this.getAllPackages()) {
      lines.push(`- \`${pkg.name}\` @ ${pkg.version}`);
    }

    lines.push("", "## Exported Symbols", "");
    const exported = this.getExportedSymbols();
    for (const sym of exported.slice(0, 300)) {
      lines.push(`- \`${sym.name}\` (${sym.kind}) from \`${sym.filePath}\``);
    }

    lines.push(
      "",
      "## Rules for AI Agents",
      "",
      "1. Only import from files listed above",
      "2. Only use packages listed above (or built-in modules)",
      "3. Only reference exported symbols that actually exist",
      "4. Do not invent API endpoints, database tables, or env variables not present in the codebase",
      "5. When suggesting new files, place them in existing directory patterns",
      ""
    );

    return lines.join("\n");
  }
}

function extToLanguage(ext: string): string {
  const map: Record<string, string> = {
    ".ts": "typescript",
    ".tsx": "typescriptreact",
    ".js": "javascript",
    ".jsx": "javascriptreact",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".py": "python",
    ".go": "go",
    ".rs": "rust",
    ".java": "java",
    ".json": "json",
    ".md": "markdown",
    ".css": "css",
    ".html": "html",
    ".vue": "vue",
    ".svelte": "svelte",
  };
  return map[ext] || "unknown";
}

function mapKeywordToKind(keyword: string): SymbolEntry["kind"] {
  switch (keyword) {
    case "function": return "function";
    case "class": return "class";
    case "type": return "type";
    case "interface": return "interface";
    case "enum": return "enum";
    default: return "variable";
  }
}
