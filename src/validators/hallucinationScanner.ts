import * as vscode from "vscode";
import * as path from "path";
import { WorkspaceIndexer } from "../indexer/workspaceIndexer";

export interface HallucinationIssue {
  type: "phantom-import" | "phantom-symbol" | "phantom-file" | "phantom-package" | "phantom-api" | "suspicious-pattern";
  message: string;
  line: number;
  column: number;
  endColumn: number;
  source: string;
  suggestion?: string;
}

export class HallucinationScanner {
  constructor(
    private indexer: WorkspaceIndexer,
    private diagnosticCollection: vscode.DiagnosticCollection
  ) {}

  async scanDocument(document: vscode.TextDocument): Promise<number> {
    const config = vscode.workspace.getConfiguration("aiGroundcheck");
    const supported = config.get<string[]>("supportedLanguages", [
      "typescript", "typescriptreact", "javascript", "javascriptreact", "python", "go", "rust", "java",
    ]);

    if (!supported.includes(document.languageId)) return 0;

    const maxSize = config.get<number>("maxFileSize", 100000);
    if (document.getText().length > maxSize) return 0;

    const issues = this.analyzeDocument(document);
    const severity = this.getSeverity(config.get<string>("severityLevel", "warning"));

    const diagnostics: vscode.Diagnostic[] = issues.map((issue) => {
      const range = new vscode.Range(
        issue.line, issue.column,
        issue.line, issue.endColumn
      );
      const diag = new vscode.Diagnostic(range, issue.message, severity);
      diag.source = "AI Groundcheck";
      diag.code = issue.type;
      if (issue.suggestion) {
        diag.relatedInformation = [
          new vscode.DiagnosticRelatedInformation(
            new vscode.Location(document.uri, range),
            `Suggestion: ${issue.suggestion}`
          ),
        ];
      }
      return diag;
    });

    this.diagnosticCollection.set(document.uri, diagnostics);
    return diagnostics.length;
  }

  async scanWorkspace(): Promise<number> {
    const config = vscode.workspace.getConfiguration("aiGroundcheck");
    const supported = config.get<string[]>("supportedLanguages", [
      "typescript", "typescriptreact", "javascript", "javascriptreact", "python", "go", "rust", "java",
    ]);

    let totalIssues = 0;
    const files = this.indexer.getAllFiles();

    for (const file of files) {
      if (!supported.includes(file.language)) continue;
      try {
        const uri = vscode.Uri.file(file.absolutePath);
        const doc = await vscode.workspace.openTextDocument(uri);
        totalIssues += await this.scanDocument(doc);
      } catch {
        // Skip unreadable files
      }
    }

    return totalIssues;
  }

  private analyzeDocument(document: vscode.TextDocument): HallucinationIssue[] {
    const text = document.getText();
    const lang = document.languageId;
    const issues: HallucinationIssue[] = [];
    const filePath = vscode.workspace.asRelativePath(document.uri);

    if (["typescript", "typescriptreact", "javascript", "javascriptreact"].includes(lang)) {
      issues.push(...this.checkJSImports(text, filePath));
      issues.push(...this.checkJSSymbols(text));
      issues.push(...this.checkPhantomAPIs(text));
    } else if (lang === "python") {
      issues.push(...this.checkPythonImports(text));
    } else if (lang === "go") {
      issues.push(...this.checkGoImports(text));
    }

    issues.push(...this.checkSuspiciousPatterns(text));

    return issues;
  }

  private checkJSImports(text: string, currentFile: string): HallucinationIssue[] {
    const issues: HallucinationIssue[] = [];
    const lines = text.split("\n");

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // Match import statements: import ... from "..."
      const importMatch = line.match(/(?:import|require)\s*(?:\(?\s*)?['"]([^'"]+)['"]/);
      if (!importMatch) continue;

      const importPath = importMatch[1];
      const col = line.indexOf(importPath);

      // Skip built-in Node modules
      if (isBuiltinModule(importPath)) continue;

      if (importPath.startsWith(".")) {
        // Relative import — check if file exists
        const resolvedDir = path.dirname(currentFile);
        const resolved = path.posix.join(resolvedDir, importPath);

        if (!this.indexer.hasFile(resolved) && !this.indexer.hasFile(resolved + "/index")) {
          // Check common extensions
          const extensions = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
          const exists = extensions.some((ext) => this.indexer.hasFile(resolved + ext));

          if (!exists) {
            issues.push({
              type: "phantom-file",
              message: `Hallucinated import: file "${importPath}" does not exist in the workspace`,
              line: i,
              column: col,
              endColumn: col + importPath.length,
              source: importPath,
              suggestion: this.suggestSimilarFile(importPath),
            });
          }
        }
      } else {
        // Package import — check if installed
        if (!this.indexer.hasPackage(importPath)) {
          issues.push({
            type: "phantom-package",
            message: `Hallucinated package: "${importPath}" is not installed in this project`,
            line: i,
            column: col,
            endColumn: col + importPath.length,
            source: importPath,
            suggestion: `Run: npm install ${importPath}`,
          });
        }
      }

      // Check named imports against exports
      const namedImportMatch = line.match(/\{\s*([^}]+)\s*\}\s*from\s*['"]/);
      if (namedImportMatch && importPath.startsWith(".")) {
        const names = namedImportMatch[1].split(",").map((n) => n.trim().split(/\s+as\s+/)[0].trim());
        for (const name of names) {
          if (!name) continue;
          if (!this.indexer.hasExportedSymbol(name, importPath)) {
            // Only flag if the source file exists (otherwise phantom-file covers it)
            const resolvedDir = path.dirname(currentFile);
            const resolved = path.posix.join(resolvedDir, importPath);
            if (this.indexer.hasFile(resolved) || this.indexer.hasFile(resolved.replace(/\.(ts|tsx|js|jsx)$/, ""))) {
              const nameCol = line.indexOf(name);
              issues.push({
                type: "phantom-symbol",
                message: `Hallucinated export: "${name}" is not exported from "${importPath}"`,
                line: i,
                column: nameCol >= 0 ? nameCol : col,
                endColumn: (nameCol >= 0 ? nameCol : col) + name.length,
                source: name,
                suggestion: this.suggestSimilarExport(name, importPath),
              });
            }
          }
        }
      }
    }

    return issues;
  }

  private checkJSSymbols(text: string): HallucinationIssue[] {
    const issues: HallucinationIssue[] = [];
    const lines = text.split("\n");

    // Check for usage of common hallucinated Web/Node APIs
    const phantomAPIs = [
      { pattern: /\bwindow\.ai\b/, name: "window.ai" },
      { pattern: /\bnavigator\.ai\b/, name: "navigator.ai" },
      { pattern: /\bprocess\.ai\b/, name: "process.ai" },
      { pattern: /\bglobalThis\.ai\b/, name: "globalThis.ai" },
    ];

    for (let i = 0; i < lines.length; i++) {
      for (const api of phantomAPIs) {
        if (api.pattern.test(lines[i])) {
          const col = lines[i].search(api.pattern);
          issues.push({
            type: "phantom-api",
            message: `Hallucinated API: "${api.name}" does not exist in standard Web/Node APIs`,
            line: i,
            column: col,
            endColumn: col + api.name.length,
            source: api.name,
          });
        }
      }
    }

    return issues;
  }

  private checkPhantomAPIs(text: string): HallucinationIssue[] {
    const issues: HallucinationIssue[] = [];
    const lines = text.split("\n");

    // Detect fetch/axios calls to API routes that don't exist
    const apiRoutePattern = /(?:fetch|axios\.(?:get|post|put|delete|patch))\s*\(\s*[`'"](\/api\/[^`'"]+)[`'"]/;

    for (let i = 0; i < lines.length; i++) {
      const match = lines[i].match(apiRoutePattern);
      if (match) {
        const apiPath = match[1];
        // Convert /api/users to app/api/users/route.ts or pages/api/users.ts
        const nextAppRoute = apiPath.replace(/^\//, "") + "/route";
        const nextPagesRoute = "pages" + apiPath;

        const routeExists =
          this.indexer.hasFile(nextAppRoute + ".ts") ||
          this.indexer.hasFile(nextAppRoute + ".js") ||
          this.indexer.hasFile(nextPagesRoute + ".ts") ||
          this.indexer.hasFile(nextPagesRoute + ".js") ||
          this.indexer.hasFile(apiPath.replace(/^\//, ""));

        if (!routeExists) {
          const col = lines[i].indexOf(apiPath);
          issues.push({
            type: "phantom-api",
            message: `Possibly hallucinated API route: "${apiPath}" — no matching route file found`,
            line: i,
            column: col,
            endColumn: col + apiPath.length,
            source: apiPath,
            suggestion: "Verify this API route exists in your project",
          });
        }
      }
    }

    return issues;
  }

  private checkPythonImports(text: string): HallucinationIssue[] {
    const issues: HallucinationIssue[] = [];
    const lines = text.split("\n");

    const builtinPython = new Set([
      "os", "sys", "json", "re", "math", "datetime", "collections", "itertools",
      "functools", "pathlib", "typing", "abc", "io", "logging", "unittest",
      "subprocess", "threading", "multiprocessing", "socket", "http", "urllib",
      "hashlib", "secrets", "copy", "pprint", "textwrap", "enum", "dataclasses",
      "contextlib", "asyncio", "concurrent", "struct", "csv", "sqlite3",
      "xml", "html", "email", "argparse", "shutil", "tempfile", "glob",
      "fnmatch", "time", "calendar", "random", "statistics", "decimal",
      "fractions", "operator", "string", "codecs", "unicodedata", "locale",
      "gettext", "base64", "binascii", "pickle", "shelve", "marshal",
      "warnings", "traceback", "inspect", "dis", "gc", "weakref",
      "types", "importlib", "pkgutil", "zipimport", "compileall",
    ]);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      // import X or from X import Y
      const importMatch = line.match(/^(?:from|import)\s+([a-zA-Z_][a-zA-Z0-9_.]*)/);
      if (!importMatch) continue;

      const moduleName = importMatch[1].split(".")[0];
      if (builtinPython.has(moduleName)) continue;

      // Check if it's an installed package or local file
      if (!this.indexer.hasPackage(moduleName) && !this.indexer.hasFile(moduleName + ".py")) {
        const col = line.indexOf(moduleName);
        issues.push({
          type: "phantom-package",
          message: `Possibly hallucinated Python import: "${moduleName}" not found in project dependencies`,
          line: i,
          column: col,
          endColumn: col + moduleName.length,
          source: moduleName,
          suggestion: `Run: pip install ${moduleName}`,
        });
      }
    }

    return issues;
  }

  private checkGoImports(text: string): HallucinationIssue[] {
    const issues: HallucinationIssue[] = [];
    const lines = text.split("\n");

    const builtinGo = new Set([
      "fmt", "os", "io", "net", "http", "encoding", "strings", "strconv",
      "sync", "context", "errors", "log", "math", "time", "sort", "bytes",
      "bufio", "crypto", "database", "flag", "path", "reflect", "regexp",
      "runtime", "testing", "unicode", "unsafe",
    ]);

    let inImportBlock = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();

      if (line === "import (") {
        inImportBlock = true;
        continue;
      }
      if (inImportBlock && line === ")") {
        inImportBlock = false;
        continue;
      }

      let importPath = "";
      if (inImportBlock) {
        const match = line.match(/^\s*(?:_\s+)?"([^"]+)"/);
        if (match) importPath = match[1];
      } else {
        const match = line.match(/^import\s+"([^"]+)"/);
        if (match) importPath = match[1];
      }

      if (!importPath) continue;

      const topLevel = importPath.split("/")[0];
      if (builtinGo.has(topLevel)) continue;

      if (!this.indexer.hasPackage(importPath)) {
        const col = lines[i].indexOf(importPath);
        issues.push({
          type: "phantom-package",
          message: `Possibly hallucinated Go import: "${importPath}" not found in go.mod`,
          line: i,
          column: col,
          endColumn: col + importPath.length,
          source: importPath,
        });
      }
    }

    return issues;
  }

  private checkSuspiciousPatterns(text: string): HallucinationIssue[] {
    const issues: HallucinationIssue[] = [];
    const lines = text.split("\n");

    const suspiciousPatterns = [
      {
        pattern: /process\.env\.([A-Z_]+)/g,
        check: (match: RegExpExecArray, lineIdx: number) => {
          // Flag env vars that look like they need to be set
          const envVar = match[1];
          const wellKnown = new Set([
            "NODE_ENV", "HOME", "PATH", "USER", "PWD", "SHELL", "LANG",
            "PORT", "HOST", "HOSTNAME", "CI", "DEBUG",
          ]);
          if (wellKnown.has(envVar)) return null;

          // Check if there's a .env file that defines it
          const envFiles = [".env", ".env.local", ".env.development"];
          for (const envFile of envFiles) {
            if (this.indexer.hasFile(envFile)) return null; // Assume it might be defined
          }

          return {
            type: "suspicious-pattern" as const,
            message: `Environment variable "${envVar}" — verify it's defined in your .env file`,
            line: lineIdx,
            column: match.index,
            endColumn: match.index + match[0].length,
            source: match[0],
            suggestion: `Add ${envVar} to your .env file`,
          };
        },
      },
    ];

    for (let i = 0; i < lines.length; i++) {
      for (const { pattern, check } of suspiciousPatterns) {
        pattern.lastIndex = 0;
        let match;
        while ((match = pattern.exec(lines[i])) !== null) {
          const issue = check(match, i);
          if (issue) issues.push(issue);
        }
      }
    }

    return issues;
  }

  private suggestSimilarFile(importPath: string): string | undefined {
    const basename = path.basename(importPath);
    const allFiles = this.indexer.getAllFiles();
    const matches = allFiles
      .filter((f) => path.basename(f.relativePath).includes(basename) ||
        basename.includes(path.basename(f.relativePath, path.extname(f.relativePath))))
      .slice(0, 3);

    if (matches.length > 0) {
      return `Did you mean: ${matches.map((f) => f.relativePath).join(", ")}?`;
    }
    return undefined;
  }

  private suggestSimilarExport(name: string, fromPath: string): string | undefined {
    const allSymbols = this.indexer.getExportedSymbols();
    const similar = allSymbols
      .filter((s) => levenshtein(s.name.toLowerCase(), name.toLowerCase()) <= 3)
      .slice(0, 3);

    if (similar.length > 0) {
      return `Did you mean: ${similar.map((s) => `${s.name} (from ${s.filePath})`).join(", ")}?`;
    }
    return undefined;
  }

  private getSeverity(level: string): vscode.DiagnosticSeverity {
    switch (level) {
      case "error": return vscode.DiagnosticSeverity.Error;
      case "warning": return vscode.DiagnosticSeverity.Warning;
      case "information": return vscode.DiagnosticSeverity.Information;
      case "hint": return vscode.DiagnosticSeverity.Hint;
      default: return vscode.DiagnosticSeverity.Warning;
    }
  }
}

function isBuiltinModule(name: string): boolean {
  const builtins = new Set([
    "assert", "buffer", "child_process", "cluster", "console", "constants",
    "crypto", "dgram", "dns", "domain", "events", "fs", "http", "https",
    "module", "net", "os", "path", "perf_hooks", "process", "punycode",
    "querystring", "readline", "repl", "stream", "string_decoder",
    "timers", "tls", "tty", "url", "util", "v8", "vm", "worker_threads",
    "zlib", "node:fs", "node:path", "node:os", "node:url", "node:util",
    "node:crypto", "node:http", "node:https", "node:stream", "node:events",
    "node:child_process", "node:buffer", "node:net", "node:tls",
    "node:worker_threads", "node:zlib", "node:readline", "node:dns",
    "node:cluster", "node:dgram", "node:assert", "node:module",
    "node:perf_hooks", "node:process", "node:querystring", "node:timers",
    "node:v8", "node:vm", "node:console", "node:constants",
  ]);

  return builtins.has(name) || name.startsWith("node:");
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));

  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
  }

  return dp[m][n];
}
