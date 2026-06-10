import * as vscode from "vscode";
import * as fs from "fs/promises";
import * as path from "path";
import * as child_process from "child_process";
import * as util from "util";
import { fileTracker } from "../core/fileTracker";
import { showDiff, ProposedChange } from "../core/diffPreview";
import { buildLspToolsSystemPrompt, LSP_TOOLS, executeLspTool, LspToolCall, LspToolResult } from "./lspTools";

const execAsync = util.promisify(child_process.exec);

export type ToolCategory = "read" | "write" | "shell";

export interface ToolCall {
  id: string;
  tool: string;
  args: Record<string, string>;
  category: ToolCategory;
  description: string;
}

export interface ToolResult {
  id: string;
  tool: string;
  success: boolean;
  output: string;
  truncated?: boolean;
}

function getRoot(): string {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
}

function resolvePath(filePath: string): string {
  const root = getRoot();
  if (!root) return filePath;
  if (path.isAbsolute(filePath)) return filePath;
  return path.join(root, filePath);
}

function isWithinWorkspace(filePath: string): boolean {
  const root = getRoot();
  if (!root) return false;
  const resolved = path.resolve(resolvePath(filePath));
  return resolved.startsWith(path.resolve(root));
}

function escapeRgQuery(query: string): string {
  return query.replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
}

function escapeGlobForRg(glob: string): string {
  return glob.replace(/\\/g, "/");
}

async function runRipgrep(
  query: string,
  options: {
    glob?: string;
    contextLines?: number;
    maxResults?: number;
    wordRegexp?: boolean;
    caseSensitive?: boolean;
    fixedStrings?: boolean;
    json?: boolean;
    type?: string;
    multiline?: boolean;
  } = {}
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const root = getRoot();
  if (!root) return { stdout: "", stderr: "No workspace open", exitCode: 1 };

  const args: string[] = [];

  if (options.fixedStrings) args.push("-F");
  if (options.wordRegexp) args.push("-w");
  if (options.caseSensitive === false) args.push("-i");
  if (options.contextLines !== undefined) {
    args.push("-C", String(options.contextLines));
  }
  if (options.maxResults !== undefined) {
    args.push("-m", String(options.maxResults));
  }
  if (options.json) args.push("--json");
  if (options.multiline) args.push("-U");
  if (options.type) args.push("-t", options.type);

  if (options.glob) {
    const globs = options.glob.split(",");
    for (const g of globs) {
      args.push("-g", escapeGlobForRg(g.trim()));
    }
  }

  args.push("--no-heading");
  args.push("--color", "never");
  args.push(query);
  args.push(".");

  try {
    const { stdout, stderr } = await execAsync(`rg ${args.map(a => `"${a}"`).join(" ")}`, {
      cwd: root,
      maxBuffer: 512_000,
      timeout: 15_000
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (err: any) {
    return {
      stdout: err.stdout || "",
      stderr: err.stderr || "",
      exitCode: err.code ?? 1
    };
  }
}

// ─── READ TOOLS ───

export async function toolReadFile(filePath: string, rangeOrSymbol?: string): Promise<ToolResult> {
  const id = `tr_${Date.now()}`;
  try {
    if (!isWithinWorkspace(filePath)) {
      return { id, tool: "readFile", success: false, output: "Error: Path is outside workspace." };
    }
    const resolved = resolvePath(filePath);
    const content = await fs.readFile(resolved, "utf8");
    const lines = content.split("\n");

    if (rangeOrSymbol && /^\d+(-\d+)?$/.test(rangeOrSymbol)) {
      const parts = rangeOrSymbol.split("-");
      const start = Math.max(0, parseInt(parts[0], 10) - 1);
      const end = parts[1] ? Math.min(lines.length, parseInt(parts[1], 10)) : start + 1;
      const slice = lines.slice(start, end);
      const numbered = slice.map((l, i) => `${start + i + 1}: ${l}`).join("\n");
      return { id, tool: "readFile", success: true, output: `Lines ${start + 1}-${end} of ${filePath} (${lines.length} total):\n\n${numbered}` };
    }

    if (rangeOrSymbol && !/^\d/.test(rangeOrSymbol)) {
      const symbol = rangeOrSymbol.trim();
      const symbolPatterns = [
        new RegExp(`^\\s*(export\\s+)?(async\\s+)?function\\s+${symbol}`, "m"),
        new RegExp(`^\\s*(export\\s+)?(abstract\\s+)?class\\s+${symbol}`, "m"),
        new RegExp(`^\\s*(export\\s+)?interface\\s+${symbol}`, "m"),
        new RegExp(`^\\s*(public|private|protected|static|async).*\\s+${symbol}\\s*\\(`, "m"),
        new RegExp(`^\\s*(export\\s+)?(const|let|var)\\s+${symbol}`, "m"),
      ];

      for (const pat of symbolPatterns) {
        const match = content.match(pat);
        if (match && match.index !== undefined) {
          const startLine = content.substring(0, match.index).split("\n").length - 1;
          const endLine = findSymbolEnd(lines, startLine);
          const slice = lines.slice(startLine, endLine);
          const numbered = slice.map((l, i) => `${startLine + i + 1}: ${l}`).join("\n");
          return { id, tool: "readFile", success: true, output: `Symbol "${symbol}" in ${filePath} (lines ${startLine + 1}-${endLine}):\n\n${numbered}` };
        }
      }
      return { id, tool: "readFile", success: false, output: `Symbol "${symbol}" not found in ${filePath}. Available symbols:\n${extractSymbols(lines).join("\n")}` };
    }

    if (lines.length > 100) {
      const outline = extractSymbols(lines);
      const head = lines.slice(0, 40).map((l, i) => `${i + 1}: ${l}`).join("\n");
      const tail = lines.slice(-20).map((l, i) => `${lines.length - 20 + i + 1}: ${l}`).join("\n");
      return {
        id, tool: "readFile", success: true,
        output: `${filePath} (${lines.length} lines)\n\n` +
          `=== Outline ===\n${outline.join("\n")}\n\n` +
          `=== First 40 lines ===\n${head}\n\n` +
          `=== Last 20 lines ===\n${tail}\n\n` +
          `[Use readFile with line range (e.g. "50-100") or symbol name to see specific sections]`,
        truncated: true
      };
    }

    const numbered = lines.map((l, i) => `${i + 1}: ${l}`).join("\n");
    return { id, tool: "readFile", success: true, output: numbered };
  } catch (err) {
    return { id, tool: "readFile", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function findSymbolEnd(lines: string[], startLine: number): number {
  let braceDepth = 0;
  let started = false;
  for (let i = startLine; i < lines.length; i++) {
    const line = lines[i];
    for (const ch of line) {
      if (ch === "{") { braceDepth++; started = true; }
      if (ch === "}") { braceDepth--; }
    }
    if (started && braceDepth <= 0) {
      return Math.min(i + 2, lines.length);
    }
    if (i - startLine > 80) return i;
  }
  return Math.min(startLine + 40, lines.length);
}

function extractSymbols(lines: string[]): string[] {
  const symbols: string[] = [];
  const patterns = [
    /^\s*(export\s+)?(async\s+)?function\s+(\w+)/,
    /^\s*(export\s+)?(abstract\s+)?class\s+(\w+)/,
    /^\s*(export\s+)?interface\s+(\w+)/,
    /^\s*(export\s+)?(const|let|var)\s+(\w+)\s*[:=]/,
  ];
  for (let i = 0; i < lines.length; i++) {
    for (const pat of patterns) {
      const m = lines[i].match(pat);
      if (m) {
        const name = m[m.length - 1] || m[3] || m[2];
        if (name && name.length > 1) {
          symbols.push(`  L${i + 1}: ${lines[i].trim().substring(0, 80)}`);
          break;
        }
      }
    }
  }
  return symbols.slice(0, 30);
}

export async function toolListDirectory(dirPath: string, depth = 2): Promise<ToolResult> {
  const id = `tr_${Date.now()}`;
  try {
    const resolved = resolvePath(dirPath || ".");
    if (!isWithinWorkspace(resolved)) {
      return { id, tool: "listDir", success: false, output: "Error: Path is outside workspace." };
    }
    const tree = await buildTree(resolved, depth, 0);
    return { id, tool: "listDir", success: true, output: tree };
  } catch (err) {
    return { id, tool: "listDir", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

async function buildTree(dir: string, maxDepth: number, currentDepth: number): Promise<string> {
  if (currentDepth >= maxDepth) return "";
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const ignore = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage", "__pycache__", ".cache"]);
  const lines: string[] = [];
  const indent = "  ".repeat(currentDepth);
  const sorted = entries
    .filter((e) => !ignore.has(e.name) && !e.name.startsWith("."))
    .sort((a, b) => {
      if (a.isDirectory() && !b.isDirectory()) return -1;
      if (!a.isDirectory() && b.isDirectory()) return 1;
      return a.name.localeCompare(b.name);
    });
  for (const entry of sorted) {
    if (entry.isDirectory()) {
      lines.push(`${indent}📁 ${entry.name}/`);
      const sub = await buildTree(path.join(dir, entry.name), maxDepth, currentDepth + 1);
      if (sub) lines.push(sub);
    } else {
      lines.push(`${indent}📄 ${entry.name}`);
    }
  }
  return lines.join("\n");
}

// ─── PHASE 1: UPGRADED SEARCH TOOLS ───

export async function toolSearch(query: string, filePattern?: string): Promise<ToolResult> {
  const id = `tr_${Date.now()}`;
  if (!getRoot()) {
    return { id, tool: "search", success: false, output: "Error: No workspace open." };
  }
  try {
    const { stdout, exitCode } = await runRipgrep(query, {
      fixedStrings: true,
      caseSensitive: false,
      glob: filePattern || undefined,
      maxResults: 100
    });
    if (exitCode === 1 && !stdout) {
      return { id, tool: "search", success: true, output: "(no matches found)" };
    }
    const lines = stdout.trim().split("\n").filter(Boolean);
    const truncated = lines.length > 100;
    const output = truncated
      ? lines.slice(0, 100).join("\n") + `\n\n... (${lines.length} total matches, showing first 100)`
      : stdout.trim();
    return { id, tool: "search", success: true, output: output || "(no matches)", truncated };
  } catch (err) {
    return { id, tool: "search", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function toolSearchContext(query: string, contextLines = 2, filePattern?: string): Promise<ToolResult> {
  const id = `tr_${Date.now()}`;
  if (!getRoot()) {
    return { id, tool: "searchContext", success: false, output: "Error: No workspace open." };
  }
  try {
    const { stdout, exitCode } = await runRipgrep(query, {
      fixedStrings: false,
      caseSensitive: false,
      contextLines,
      glob: filePattern || undefined,
      maxResults: 50
    });
    if (exitCode === 1 && !stdout) {
      return { id, tool: "searchContext", success: true, output: "(no matches found)" };
    }
    const lines = stdout.trim().split("\n").filter(Boolean);
    const total = lines.length;
    const truncated = total > 200;
    const output = truncated
      ? lines.slice(0, 200).join("\n") + `\n\n... (${total} total lines, showing first 200)`
      : stdout.trim();
    return { id, tool: "searchContext", success: true, output: output || "(no matches)", truncated };
  } catch (err) {
    return { id, tool: "searchContext", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function toolSearchSymbols(query: string, symbolKind?: string, filePattern?: string): Promise<ToolResult> {
  const id = `tr_${Date.now()}`;
  if (!getRoot()) {
    return { id, tool: "searchSymbols", success: false, output: "Error: No workspace open." };
  }
  try {
    let rgQuery: string;
    if (symbolKind === "function") {
      rgQuery = `^(export\\s+)?(async\\s+)?function\\s+${escapeRgQuery(query)}`;
    } else if (symbolKind === "class") {
      rgQuery = `^(export\\s+)?(abstract\\s+)?class\\s+${escapeRgQuery(query)}`;
    } else if (symbolKind === "interface") {
      rgQuery = `^(export\\s+)?interface\\s+${escapeRgQuery(query)}`;
    } else if (symbolKind === "variable") {
      rgQuery = `^(export\\s+)?(const|let|var)\\s+${escapeRgQuery(query)}`;
    } else {
      rgQuery = `(function|class|interface|enum|type)\\s+${escapeRgQuery(query)}`;
    }

    const { stdout, exitCode } = await runRipgrep(rgQuery, {
      glob: filePattern || undefined,
      maxResults: 50,
      contextLines: 1,
      caseSensitive: false
    });
    if (exitCode === 1 && !stdout) {
      return { id, tool: "searchSymbols", success: true, output: "(no matching symbols found)" };
    }
    return { id, tool: "searchSymbols", success: true, output: stdout.trim() || "(no matches)" };
  } catch (err) {
    return { id, tool: "searchSymbols", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function toolSearchReferences(symbol: string, filePattern?: string): Promise<ToolResult> {
  const id = `tr_${Date.now()}`;
  if (!getRoot()) {
    return { id, tool: "searchReferences", success: false, output: "Error: No workspace open." };
  }
  try {
    const { stdout, exitCode } = await runRipgrep(escapeRgQuery(symbol), {
      wordRegexp: true,
      fixedStrings: true,
      caseSensitive: false,
      glob: filePattern || undefined,
      maxResults: 100,
      contextLines: 1
    });
    if (exitCode === 1 && !stdout) {
      return { id, tool: "searchReferences", success: true, output: "(no references found)" };
    }
    const lines = stdout.trim().split("\n").filter(Boolean);
    const truncated = lines.length > 100;
    const output = truncated
      ? lines.slice(0, 100).join("\n") + `\n\n... (${lines.length} total matches, showing first 100)`
      : stdout.trim();
    return { id, tool: "searchReferences", success: true, output: output || "(no references)", truncated };
  } catch (err) {
    return { id, tool: "searchReferences", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function toolSearchImports(moduleName?: string): Promise<ToolResult> {
  const id = `tr_${Date.now()}`;
  if (!getRoot()) {
    return { id, tool: "searchImports", success: false, output: "Error: No workspace open." };
  }
  try {
    const query = moduleName
      ? `(import|require)\\s+.*${escapeRgQuery(moduleName)}`
      : `^(import |const .+ = require)`;

    const { stdout, exitCode } = await runRipgrep(query, {
      glob: "*.{ts,tsx,js,jsx,mjs,cjs}",
      maxResults: 100,
      contextLines: 0,
      caseSensitive: false
    });
    if (exitCode === 1 && !stdout) {
      return { id, tool: "searchImports", success: true, output: moduleName ? `No imports of "${moduleName}" found.` : "(no import statements found)" };
    }
    const lines = stdout.trim().split("\n").filter(Boolean);
    const truncated = lines.length > 100;
    const output = truncated
      ? lines.slice(0, 100).join("\n") + `\n\n... (${lines.length} total imports, showing first 100)`
      : stdout.trim();
    return { id, tool: "searchImports", success: true, output: output || "(no imports)", truncated };
  } catch (err) {
    return { id, tool: "searchImports", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function toolSearchFiles(query: string): Promise<ToolResult> {
  const id = `tr_${Date.now()}`;
  try {
    const root = getRoot();
    if (!root) {
      return { id, tool: "searchFiles", success: false, output: "Error: No workspace open." };
    }
    const uris = await vscode.workspace.findFiles(
      "**/*",
      "**/{node_modules,.git,dist,build,.next,coverage,__pycache__,.cache}/**",
      200
    );
    const allFiles = uris.map((u) => ({
      fsPath: u.fsPath,
      relative: vscode.workspace.asRelativePath(u)
    }));

    const scored = allFiles
      .map((f) => {
        const lowerRel = f.relative.toLowerCase();
        const lowerQuery = query.toLowerCase();
        let score = 0;
        const base = path.basename(lowerRel);
        if (base === lowerQuery) score += 100;
        else if (base.includes(lowerQuery)) score += 50;
        else if (base.startsWith(lowerQuery)) score += 40;
        else if (lowerRel.includes(lowerQuery)) score += 20;
        const queryParts = query.split(/[\s_-]+/);
        for (const part of queryParts) {
          if (part.length < 2) continue;
          if (base.includes(part.toLowerCase())) score += 15;
          if (lowerRel.includes(part.toLowerCase())) score += 5;
        }
        score -= f.relative.length * 0.3;
        return { path: f.relative, score };
      })
      .filter((f) => f.score > 1)
      .sort((a, b) => b.score - a.score)
      .slice(0, 30);

    if (scored.length === 0) {
      return { id, tool: "searchFiles", success: true, output: `No files matching "${query}" found.` };
    }
    return {
      id, tool: "searchFiles", success: true,
      output: scored.map((f) => `${f.path}  (score: ${Math.round(f.score)})`).join("\n")
    };
  } catch (err) {
    return { id, tool: "searchFiles", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function toolFindFiles(pattern: string): Promise<ToolResult> {
  const id = `tr_${Date.now()}`;
  const root = getRoot();
  if (!root) {
    return { id, tool: "findFiles", success: false, output: "Error: No workspace open." };
  }
  try {
    const uris = await vscode.workspace.findFiles(pattern, "**/node_modules/**", 50);
    const files = uris.map((u) => vscode.workspace.asRelativePath(u));
    return {
      id, tool: "findFiles", success: true,
      output: files.length ? files.join("\n") : "(no files found)"
    };
  } catch (err) {
    return { id, tool: "findFiles", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function toolSemanticSearch(query: string): Promise<ToolResult> {
  const id = `tr_${Date.now()}`;
  try {
    const { semanticSearch, formatSemanticResults } = await import("../core/semanticSearch");
    const results = await semanticSearch(query);
    const output = formatSemanticResults(results);
    return { id, tool: "semanticSearch", success: true, output };
  } catch (err) {
    return { id, tool: "semanticSearch", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// ─── PHASE 2: CODE NAVIGATION TOOLS ───

export async function toolReadSymbols(filePath: string): Promise<ToolResult> {
  const id = `tr_${Date.now()}`;
  try {
    if (!isWithinWorkspace(filePath)) {
      return { id, tool: "readSymbols", success: false, output: "Error: Path is outside workspace." };
    }
    const resolved = resolvePath(filePath);
    const content = await fs.readFile(resolved, "utf8");
    const lines = content.split("\n");
    const symbols = extractSymbols(lines);
    if (symbols.length === 0) {
      return { id, tool: "readSymbols", success: true, output: `No top-level symbols found in ${filePath}.` };
    }
    return {
      id, tool: "readSymbols", success: true,
      output: `Symbols in ${filePath}:\n` + symbols.join("\n")
    };
  } catch (err) {
    return { id, tool: "readSymbols", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function toolReadMultipleFiles(filePaths: string[]): Promise<ToolResult> {
  const id = `tr_${Date.now()}`;
  try {
    if (!filePaths || filePaths.length === 0) {
      return { id, tool: "readMultipleFiles", success: false, output: "Error: No files specified." };
    }
    if (filePaths.length > 10) {
      return { id, tool: "readMultipleFiles", success: false, output: "Error: Maximum 10 files at once." };
    }
    const results: string[] = [];
    for (const fp of filePaths) {
      const result = await toolReadFile(fp);
      results.push(`--- ${fp} ---\n${result.output}`);
    }
    return { id, tool: "readMultipleFiles", success: true, output: results.join("\n\n") };
  } catch (err) {
    return { id, tool: "readMultipleFiles", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function toolGetTechStack(): Promise<ToolResult> {
  const id = `tr_${Date.now()}`;
  try {
    const { getStackContext } = await import("../core/stackDetector");
    const ctx = await getStackContext();
    return {
      id, tool: "getTechStack", success: true,
      output: ctx || "No tech stack detected (no package.json found)."
    };
  } catch (err) {
    return { id, tool: "getTechStack", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function toolGitHistory(filePath?: string, maxCount = 10): Promise<ToolResult> {
  const id = `tr_${Date.now()}`;
  try {
    const root = getRoot();
    if (!root) return { id, tool: "gitHistory", success: false, output: "Error: No workspace open." };
    const target = filePath ? resolvePath(filePath) : root;
    const relPath = filePath ? (path.isAbsolute(filePath) ? path.relative(root, filePath) : filePath) : "";
    const cmd = relPath
      ? `git log --oneline -${maxCount} -- "${relPath}"`
      : `git log --oneline -${maxCount}`;
    const { stdout, stderr } = await execAsync(cmd, { cwd: root, timeout: 10_000, maxBuffer: 64_000 });
    if (stderr && !stdout) {
      return { id, tool: "gitHistory", success: false, output: `Git error: ${stderr.trim()}` };
    }
    return {
      id, tool: "gitHistory", success: true,
      output: stdout.trim() || "(no commits found)"
    };
  } catch (err: any) {
    if (err.code === 128) {
      return { id, tool: "gitHistory", success: true, output: "(not a git repository)" };
    }
    return { id, tool: "gitHistory", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// ─── WRITE TOOLS ───

export async function toolWriteFile(filePath: string, content: string): Promise<ToolResult> {
  const id = `tw_${Date.now()}`;
  try {
    if (!isWithinWorkspace(filePath)) {
      return { id, tool: "writeFile", success: false, output: "Error: Path is outside workspace." };
    }
    const resolved = resolvePath(filePath);
    const agenticMode = vscode.workspace.getConfiguration("explicitAI").get<boolean>("agenticMode", true);
    if (!agenticMode) {
      let originalContent = "";
      try { originalContent = await fs.readFile(resolved, "utf8"); } catch { /* new file */ }
      const change: ProposedChange = {
        filePath: resolved,
        relativePath: filePath,
        originalContent,
        proposedContent: content,
        isNew: !originalContent
      };
      const accepted = await showDiff(change);
      if (!accepted) {
        return { id, tool: "writeFile", success: false, output: "Change rejected by user." };
      }
    }
    await fileTracker.recordChange(resolved, content);
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    await fs.writeFile(resolved, content, "utf8");
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved));
    await vscode.window.showTextDocument(doc, { preview: true });
    return { id, tool: "writeFile", success: true, output: `Written ${content.length} chars to ${filePath}` };
  } catch (err) {
    return { id, tool: "writeFile", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function toolEditFile(filePath: string, oldText: string, newText: string): Promise<ToolResult> {
  const id = `tw_${Date.now()}`;
  try {
    if (!oldText || !oldText.trim()) {
      return { id, tool: "editFile", success: false, output: "Error: oldText cannot be empty. To insert text, use the 'insertAt' tool instead, or provide the exact line(s) you want to replace." };
    }
    if (!isWithinWorkspace(filePath)) {
      return { id, tool: "editFile", success: false, output: "Error: Path is outside workspace." };
    }
    const resolved = resolvePath(filePath);
    const content = await fs.readFile(resolved, "utf8");
    if (!content.includes(oldText)) {
      const firstLine = oldText.split("\n")[0].trim();
      const lines = content.split("\n");
      const partialMatches = lines
        .map((l, i) => ({ line: i + 1, text: l }))
        .filter((l) => l.text.includes(firstLine.substring(0, 20)))
        .slice(0, 3);
      const hint = partialMatches.length
        ? `\nPartial matches near: ${partialMatches.map((m) => `line ${m.line}`).join(", ")}`
        : "\nTip: Use 'readFile' first to see the exact content, then copy the exact text to replace.";
      return { id, tool: "editFile", success: false, output: `Error: Could not find the text to replace in the file.${hint}` };
    }
    const occurrences = content.split(oldText).length - 1;
    if (occurrences > 1) {
      return { id, tool: "editFile", success: false, output: `Error: Found ${occurrences} occurrences of the text. Include more surrounding lines to make it unique.` };
    }
    const updated = content.replace(oldText, newText);
    await fileTracker.recordChange(resolved, updated);
    await fs.writeFile(resolved, updated, "utf8");
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved));
    await vscode.window.showTextDocument(doc, { preview: true });
    return { id, tool: "editFile", success: true, output: `Replaced text in ${filePath} (${oldText.length} → ${newText.length} chars)` };
  } catch (err) {
    return { id, tool: "editFile", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function toolInsertAt(filePath: string, line: number, text: string, position: "before" | "after" = "before"): Promise<ToolResult> {
  const id = `tw_${Date.now()}`;
  try {
    if (!isWithinWorkspace(filePath)) {
      return { id, tool: "insertAt", success: false, output: "Error: Path is outside workspace." };
    }
    if (!text) {
      return { id, tool: "insertAt", success: false, output: "Error: text to insert cannot be empty." };
    }
    const resolved = resolvePath(filePath);
    const content = await fs.readFile(resolved, "utf8");
    const lines = content.split("\n");
    const targetLine = Math.max(0, Math.min(line, lines.length));
    const insertIdx = position === "after" ? targetLine + 1 : targetLine;
    const textLines = text.split("\n");
    lines.splice(insertIdx, 0, ...textLines);
    const updated = lines.join("\n");
    await fileTracker.recordChange(resolved, updated);
    await fs.writeFile(resolved, updated, "utf8");
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved));
    await vscode.window.showTextDocument(doc, { preview: true });
    return { id, tool: "insertAt", success: true, output: `Inserted ${textLines.length} line(s) at line ${insertIdx + 1} in ${filePath}` };
  } catch (err) {
    return { id, tool: "insertAt", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function toolCreateDirectory(dirPath: string): Promise<ToolResult> {
  const id = `tw_${Date.now()}`;
  try {
    if (!isWithinWorkspace(dirPath)) {
      return { id, tool: "createDir", success: false, output: "Error: Path is outside workspace." };
    }
    const resolved = resolvePath(dirPath);
    await fs.mkdir(resolved, { recursive: true });
    return { id, tool: "createDir", success: true, output: `Created directory: ${dirPath}` };
  } catch (err) {
    return { id, tool: "createDir", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function toolDeleteFile(filePath: string): Promise<ToolResult> {
  const id = `tw_${Date.now()}`;
  try {
    if (!isWithinWorkspace(filePath)) {
      return { id, tool: "deleteFile", success: false, output: "Error: Path is outside workspace." };
    }
    const resolved = resolvePath(filePath);
    await fileTracker.recordDeletion(resolved);
    await fs.unlink(resolved);
    return { id, tool: "deleteFile", success: true, output: `Deleted: ${filePath}` };
  } catch (err) {
    return { id, tool: "deleteFile", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// ─── SHELL TOOLS ───

export async function toolRunCommand(command: string, cwd?: string): Promise<ToolResult> {
  const id = `ts_${Date.now()}`;
  const root = getRoot();
  const workDir = cwd ? resolvePath(cwd) : root;
  try {
    const { stdout, stderr } = await execAsync(command, {
      cwd: workDir,
      timeout: 60_000,
      maxBuffer: 512_000
    });
    const output = [
      stdout.trim() ? `stdout:\n${stdout.trim()}` : "",
      stderr.trim() ? `stderr:\n${stderr.trim()}` : ""
    ].filter(Boolean).join("\n\n");
    return { id, tool: "runCommand", success: true, output: output || "(no output)" };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const output = [
      e.stdout?.trim() ? `stdout:\n${e.stdout.trim()}` : "",
      e.stderr?.trim() ? `stderr:\n${e.stderr.trim()}` : "",
      `exit error: ${e.message ?? String(err)}`
    ].filter(Boolean).join("\n\n");
    return { id, tool: "runCommand", success: false, output };
  }
}

// ─── PHASE 3: AI MEMORY TOOL ───

export async function toolAiRemember(content: string, category?: string, tags?: string): Promise<ToolResult> {
  const id = `tr_${Date.now()}`;
  try {
    const root = getRoot();
    if (!root) return { id, tool: "aiRemember", success: false, output: "Error: No workspace open." };
    const { projectMemory } = await import("../core/memory");
    await projectMemory.load(root);
    const tagList = tags ? tags.split(",").map((t) => t.trim()).filter(Boolean) : [];
    projectMemory.add({
      content,
      category: (category as any) || "knowledge",
      source: "ai",
      tags: tagList
    });
    await projectMemory.persist(root);
    return { id, tool: "aiRemember", success: true, output: `Remembered: ${content.substring(0, 100)}${content.length > 100 ? "..." : ""}` };
  } catch (err) {
    return { id, tool: "aiRemember", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function toolAiRecall(query: string): Promise<ToolResult> {
  const id = `tr_${Date.now()}`;
  try {
    const root = getRoot();
    if (!root) return { id, tool: "aiRecall", success: false, output: "Error: No workspace open." };
    const { projectMemory } = await import("../core/memory");
    await projectMemory.load(root);
    const ctx = projectMemory.buildContext(query);
    return {
      id, tool: "aiRecall", success: true,
      output: ctx || "(no relevant memories found)"
    };
  } catch (err) {
    return { id, tool: "aiRecall", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// ─── TOOL REGISTRY ───

export interface ToolDefinition {
  name: string;
  description: string;
  category: ToolCategory;
  parameters: Record<string, { type: string; description: string; required: boolean }>;
}

export const BUILTIN_TOOLS: ToolDefinition[] = [
  // ─── Read / File ───
  {
    name: "readFile",
    description: "Read file contents. For large files shows outline + key sections. Use 'range' for specific lines or symbol name.",
    category: "read",
    parameters: {
      path: { type: "string", description: "Relative path to the file", required: true },
      range: { type: "string", description: "Line range (e.g. '10-50') or symbol name (e.g. 'MyClass', 'handleLogin')", required: false }
    }
  },
  {
    name: "readMultipleFiles",
    description: "Read multiple files at once (up to 10). Faster than calling readFile repeatedly.",
    category: "read",
    parameters: {
      filePaths: { type: "array", description: "Array of file paths to read (e.g. [\"src/a.ts\", \"src/b.ts\"])", required: true }
    }
  },
  {
    name: "readSymbols",
    description: "List all top-level symbols (functions, classes, interfaces, variables) in a file with line numbers.",
    category: "read",
    parameters: {
      path: { type: "string", description: "Relative path to the file", required: true }
    }
  },
  {
    name: "listDir",
    description: "List directory contents with tree structure",
    category: "read",
    parameters: {
      path: { type: "string", description: "Relative path to directory (default: root)", required: false },
      depth: { type: "number", description: "Max depth (default: 2)", required: false }
    }
  },

  // ─── Search / Grep ───
  {
    name: "search",
    description: "Basic text search across workspace files (fast, no context lines). Use for quick keyword lookups.",
    category: "read",
    parameters: {
      query: { type: "string", description: "Text to search for (case-insensitive)", required: true },
      filePattern: { type: "string", description: "File glob pattern (e.g. '*.ts' or '*.{ts,js}')", required: false }
    }
  },
  {
    name: "searchContext",
    description: "Search with surrounding code context lines. Use when you need to understand how matches are used.",
    category: "read",
    parameters: {
      query: { type: "string", description: "Regex or text pattern to search for", required: true },
      contextLines: { type: "number", description: "Lines of context before/after each match (default: 2)", required: false },
      filePattern: { type: "string", description: "File glob pattern (e.g. '*.ts')", required: false }
    }
  },
  {
    name: "searchSymbols",
    description: "Find function, class, interface, or variable definitions matching a name pattern.",
    category: "read",
    parameters: {
      query: { type: "string", description: "Symbol name or pattern to search for", required: true },
      symbolKind: { type: "string", description: "Type of symbol: 'function', 'class', 'interface', 'variable', or empty for all", required: false },
      filePattern: { type: "string", description: "File glob pattern", required: false }
    }
  },
  {
    name: "searchReferences",
    description: "Find all usages/references of a symbol across the workspace (word-boundary match).",
    category: "read",
    parameters: {
      symbol: { type: "string", description: "Symbol name to find usages of", required: true },
      filePattern: { type: "string", description: "File glob pattern to narrow search", required: false }
    }
  },
  {
    name: "searchImports",
    description: "Find import and require statements. Optionally filter by module name.",
    category: "read",
    parameters: {
      moduleName: { type: "string", description: "Module name to search for in imports (optional, shows all imports if empty)", required: false }
    }
  },
  {
    name: "searchFiles",
    description: "Find files by name with fuzzy scoring. Accepts partial names like 'user controller' or 'auth.middleware'.",
    category: "read",
    parameters: {
      query: { type: "string", description: "File name or pattern to search for", required: true }
    }
  },
  {
    name: "findFiles",
    description: "Find files matching a glob pattern",
    category: "read",
    parameters: {
      pattern: { type: "string", description: "Glob pattern (e.g. **/*.test.ts)", required: true }
    }
  },
  {
    name: "semanticSearch",
    description: "Search code by meaning/intent (finds functions, classes, patterns related to a concept)",
    category: "read",
    parameters: {
      query: { type: "string", description: "What you're looking for (e.g. 'authentication logic', 'payment processing', 'user permissions')", required: true }
    }
  },

  // ─── Code Navigation ───
  {
    name: "getTechStack",
    description: "Detect and return the project's tech stack (framework, language, test tools, etc.)",
    category: "read",
    parameters: {}
  },
  {
    name: "gitHistory",
    description: "Show recent git commits for the whole project or a specific file.",
    category: "read",
    parameters: {
      filePath: { type: "string", description: "Specific file path to show history for (optional)", required: false },
      maxCount: { type: "number", description: "Maximum number of commits to show (default: 10)", required: false }
    }
  },

  // ─── Write ───
  {
    name: "writeFile",
    description: "Create or overwrite a file with content",
    category: "write",
    parameters: {
      path: { type: "string", description: "Relative path for the file", required: true },
      content: { type: "string", description: "File content to write", required: true }
    }
  },
  {
    name: "editFile",
    description: "Replace specific text in a file (find and replace)",
    category: "write",
    parameters: {
      path: { type: "string", description: "Relative path to the file", required: true },
      oldText: { type: "string", description: "Exact text to find (must be unique in file)", required: true },
      newText: { type: "string", description: "Replacement text", required: true }
    }
  },
  {
    name: "insertAt",
    description: "Insert text at a specific line number (use this to ADD new code without replacing)",
    category: "write",
    parameters: {
      path: { type: "string", description: "Relative path to the file", required: true },
      line: { type: "number", description: "Line number to insert at (1-based, 0 = top of file)", required: true },
      text: { type: "string", description: "Text to insert", required: true },
      position: { type: "string", description: "'before' or 'after' the specified line (default: before)", required: false }
    }
  },
  {
    name: "createDir",
    description: "Create a directory (and parent directories)",
    category: "write",
    parameters: {
      path: { type: "string", description: "Relative path for the directory", required: true }
    }
  },
  {
    name: "deleteFile",
    description: "Delete a file from the workspace",
    category: "write",
    parameters: {
      path: { type: "string", description: "Relative path to the file to delete", required: true }
    }
  },

  // ─── Shell ───
  {
    name: "runCommand",
    description: "Execute a shell command in the workspace",
    category: "shell",
    parameters: {
      command: { type: "string", description: "Shell command to run", required: true },
      cwd: { type: "string", description: "Working directory (relative, default: workspace root)", required: false }
    }
  },

  // ─── AI Memory ───
  {
    name: "aiRemember",
    description: "Save an important fact, decision, or pattern to project memory for future reference.",
    category: "read",
    parameters: {
      content: { type: "string", description: "What to remember", required: true },
      category: { type: "string", description: "Category: 'decision', 'preference', 'knowledge', 'pattern', 'warning' (default: 'knowledge')", required: false },
      tags: { type: "string", description: "Comma-separated tags for categorization", required: false }
    }
  },
  {
    name: "aiRecall",
    description: "Search project memory for relevant facts, decisions, or patterns.",
    category: "read",
    parameters: {
      query: { type: "string", description: "What to search for in memory", required: true }
    }
  },

  // ─── LSP-powered Code Intelligence ───
  {
    name: "getDiagnostics",
    description: "Get all compiler/linter errors and warnings for a file.",
    category: "read",
    parameters: {
      filePath: { type: "string", description: "Relative path to the file", required: true },
      severity: { type: "string", description: "Filter by severity: 'error', 'warning', 'information', 'hint' (optional)", required: false }
    }
  },
  {
    name: "getDefinition",
    description: "Go to definition: find where a symbol is declared.",
    category: "read",
    parameters: {
      filePath: { type: "string", description: "Relative path to the file", required: true },
      line: { type: "number", description: "Line number (1-based)", required: true },
      character: { type: "number", description: "Character offset on the line", required: true }
    }
  },
  {
    name: "getReferences",
    description: "Find all references to a symbol across the project (LSP-based, more accurate than grep).",
    category: "read",
    parameters: {
      filePath: { type: "string", description: "Relative path to the file", required: true },
      line: { type: "number", description: "Line number (1-based)", required: true },
      character: { type: "number", description: "Character offset on the line", required: true }
    }
  },
  {
    name: "getHoverInfo",
    description: "Show type information and documentation for a symbol at a position.",
    category: "read",
    parameters: {
      filePath: { type: "string", description: "Relative path to the file", required: true },
      line: { type: "number", description: "Line number (1-based)", required: true },
      character: { type: "number", description: "Character offset on the line", required: true }
    }
  },
  {
    name: "getDocumentSymbols",
    description: "List all symbols (functions, classes, variables) in a file with their ranges.",
    category: "read",
    parameters: {
      filePath: { type: "string", description: "Relative path to the file", required: true }
    }
  },
  {
    name: "getWorkspaceSymbols",
    description: "Search for symbols across the entire workspace by name.",
    category: "read",
    parameters: {
      query: { type: "string", description: "Symbol name or partial name to search for", required: true },
      maxResults: { type: "number", description: "Maximum results to return (default: 20)", required: false }
    }
  },
  {
    name: "getCodeActions",
    description: "Get available quick-fixes and refactorings for a file at a specific line.",
    category: "read",
    parameters: {
      filePath: { type: "string", description: "Relative path to the file", required: true },
      line: { type: "number", description: "Line number (1-based) to get code actions for", required: true }
    }
  },
  {
    name: "getImplementations",
    description: "Find all implementations of an interface or abstract method.",
    category: "read",
    parameters: {
      filePath: { type: "string", description: "Relative path to the file", required: true },
      line: { type: "number", description: "Line number (1-based)", required: true },
      character: { type: "number", description: "Character offset on the line", required: true }
    }
  },
  {
    name: "getTypeDefinition",
    description: "Go to the type definition of a symbol (e.g., the type/interface rather than the implementation).",
    category: "read",
    parameters: {
      filePath: { type: "string", description: "Relative path to the file", required: true },
      line: { type: "number", description: "Line number (1-based)", required: true },
      character: { type: "number", description: "Character offset on the line", required: true }
    }
  }
];

/**
 * Execute a tool call by name.
 */
export async function executeBuiltinTool(call: ToolCall): Promise<ToolResult> {
  switch (call.tool) {
    case "readFile":
      return toolReadFile(call.args.path ?? "", call.args.range);
    case "readMultipleFiles":
      return toolReadMultipleFiles(JSON.parse(call.args.filePaths ?? "[]"));
    case "readSymbols":
      return toolReadSymbols(call.args.path ?? "");
    case "listDir":
      return toolListDirectory(call.args.path, parseInt(call.args.depth ?? "2", 10));
    case "search":
      return toolSearch(call.args.query ?? "", call.args.filePattern);
    case "searchContext":
      return toolSearchContext(call.args.query ?? "", parseInt(call.args.contextLines ?? "2", 10), call.args.filePattern);
    case "searchSymbols":
      return toolSearchSymbols(call.args.query ?? "", call.args.symbolKind, call.args.filePattern);
    case "searchReferences":
      return toolSearchReferences(call.args.symbol ?? "", call.args.filePattern);
    case "searchImports":
      return toolSearchImports(call.args.moduleName);
    case "searchFiles":
      return toolSearchFiles(call.args.query ?? "");
    case "findFiles":
      return toolFindFiles(call.args.pattern ?? "");
    case "semanticSearch":
      return toolSemanticSearch(call.args.query ?? "");
    case "getTechStack":
      return toolGetTechStack();
    case "gitHistory":
      return toolGitHistory(call.args.filePath, parseInt(call.args.maxCount ?? "10", 10));
    case "writeFile":
      return toolWriteFile(call.args.path ?? "", call.args.content ?? "");
    case "editFile":
      return toolEditFile(call.args.path ?? "", call.args.oldText ?? "", call.args.newText ?? "");
    case "createDir":
      return toolCreateDirectory(call.args.path ?? "");
    case "deleteFile":
      return toolDeleteFile(call.args.path ?? "");
    case "insertAt":
      return toolInsertAt(
        call.args.path ?? "",
        parseInt(call.args.line ?? "0", 10),
        call.args.text ?? "",
        (call.args.position as "before" | "after") ?? "before"
      );
    case "runCommand":
      return toolRunCommand(call.args.command ?? "", call.args.cwd);
    case "aiRemember":
      return toolAiRemember(call.args.content ?? "", call.args.category, call.args.tags);
    case "aiRecall":
      return toolAiRecall(call.args.query ?? "");
    // LSP tools
    case "getDiagnostics":
    case "getDefinition":
    case "getReferences":
    case "getHoverInfo":
    case "getDocumentSymbols":
    case "getWorkspaceSymbols":
    case "getCodeActions":
    case "getImplementations":
    case "getTypeDefinition":
      return await executeLspTool(call as unknown as LspToolCall);
    default:
      return { id: call.id, tool: call.tool, success: false, output: `Unknown tool: ${call.tool}` };
  }
}

/**
 * Build a description of available tools for the system prompt.
 */
export function buildToolsSystemPrompt(): string {
  return `You have built-in tools to read, write, and search files in the user's workspace.

HOW TO USE TOOLS:
\`\`\`tool
{"tool": "toolName", "args": {"key": "value"}}
\`\`\`

If your native output format uses function calling (e.g. <|tool_call_begin|> functions.toolName <|tool_call_argument_begin|> {...}), that format is also supported.

Or use natural language (e.g. "Let me read src/main.ts") and the tool will auto-execute.

AVAILABLE TOOLS:

═══ FILE READING ═══
• readFile(path, range?) — Read a file. Range can be line numbers ("10-50") or symbol name ("MyClass").
• readMultipleFiles(filePaths) — Read up to 10 files at once. Faster than repeated readFile calls.
• readSymbols(path) — List all top-level functions, classes, interfaces with line numbers.
• listDir(path?, depth?) — Show directory tree.

═══ SEARCH (Grep) ═══
• search(query, filePattern?) — Quick text search across files (case-insensitive, no context).
• searchContext(query, contextLines?, filePattern?) — Search with N lines of context. Use for understanding code around matches.
• searchSymbols(query, symbolKind?, filePattern?) — Find definitions: functions, classes, interfaces, variables.
• searchReferences(symbol, filePattern?) — Find all usages of a symbol (word-boundary match).
• searchImports(moduleName?) — Find import/require statements. Leave empty to list all imports.
• searchFiles(query) — Find files by name with fuzzy matching (e.g. "user auth middleware").
• findFiles(pattern) — Find files by glob pattern (e.g. "**/*.test.ts").
• semanticSearch(query) — Find code by concept/meaning (e.g. "authentication logic").

═══ CODE NAVIGATION ═══
• getTechStack() — Detect the project's tech stack (framework, language, tools).
• gitHistory(filePath?, maxCount?) — Show recent git commits.

═══ FILE WRITING (requires approval) ═══
• writeFile(path, content) — Create or overwrite a file.
• editFile(path, oldText, newText) — Replace exact text. MUST include unique surrounding context.
• insertAt(path, line, text, position?) — Insert at line number (use for adding new code).
• createDir(path) — Create directory.
• deleteFile(path) — Delete file.

═══ SHELL (requires approval) ═══
• runCommand(command, cwd?) — Execute a shell command in the workspace.

═══ MEMORY ═══
• aiRemember(content, category?, tags?) — Save important facts/decisions to project memory.
• aiRecall(query) — Search past memories for relevant context.

═══ CODE INTELLIGENCE (LSP-powered) ═══
{${buildLspToolsSystemPrompt()}}

GUIDELINES:
• Always use relative paths (e.g. "src/main.ts").
• Read tools execute immediately. Write/shell tools need approval.
• For editFile: ALWAYS read the file first, then copy the EXACT text including surrounding lines.
• To add new code without replacing, use insertAt with the target line number.
• You can chain tools: read → search → edit. Each result is visible for the next step.
• When the user asks about code, use search tools FIRST to find relevant files, then read them.`;
}

// ─── PHASE 4: WORKSPACE INDEX ───

export interface WorkspaceIndex {
  files: string[];
  indexedAt: number;
}

let workspaceIndex: WorkspaceIndex | null = null;

export async function buildWorkspaceIndex(): Promise<WorkspaceIndex> {
  const root = getRoot();
  if (!root) return { files: [], indexedAt: 0 };
  const uris = await vscode.workspace.findFiles(
    "**/*.{ts,tsx,js,jsx,mjs,cjs,cs,java,py,go,rs,vue,svelte,html,css,scss,less,json,yaml,yml,md,graphql,sql,sh}",
    "**/{node_modules,.git,dist,build,.next,coverage,__pycache__,.cache,target,venv}/**",
    5000
  );
  workspaceIndex = {
    files: uris.map((u) => vscode.workspace.asRelativePath(u)),
    indexedAt: Date.now()
  };
  return workspaceIndex;
}

export function getWorkspaceIndex(): WorkspaceIndex | null {
  if (workspaceIndex && (Date.now() - workspaceIndex.indexedAt) < 60_000) {
    return workspaceIndex;
  }
  return null;
}

export function invalidateWorkspaceIndex(): void {
  workspaceIndex = null;
}
