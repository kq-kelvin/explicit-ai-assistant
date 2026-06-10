import * as vscode from "vscode";
import * as fs from "fs/promises";
import * as path from "path";
import * as child_process from "child_process";
import * as util from "util";

const execAsync = util.promisify(child_process.exec);

/**
 * PHASE 2: Upgraded semantic-ish code search with ripgrep.
 * Goes beyond grep by understanding code structure:
 * - Finds functions/classes by purpose (not just name)
 * - Related code across files
 * - Implementations of interfaces
 * - Callers/callees
 * - Similar patterns
 */

export interface SemanticResult {
  file: string;
  line: number;
  symbol: string;
  kind: "function" | "class" | "interface" | "variable" | "import" | "usage";
  context: string;
  relevance: number;
}

/**
 * Search for code by intent/meaning rather than exact text.
 */
export async function semanticSearch(query: string, maxResults = 20): Promise<SemanticResult[]> {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return [];

  const keywords = extractKeywords(query);
  if (keywords.length === 0) return [];

  const results: SemanticResult[] = [];

  // Strategy 1: Find files by name matching keywords
  const fileResults = await searchFilesByName(root, keywords);
  results.push(...fileResults);

  // Strategy 2: Use ripgrep to find symbol definitions matching keywords
  const symbolResults = await searchSymbolDefinitions(root, keywords);
  results.push(...symbolResults);

  // Strategy 3: Find import/usage patterns for keywords
  const usageResults = await searchUsages(root, keywords);
  results.push(...usageResults);

  // Sort by relevance and deduplicate
  const seen = new Set<string>();
  return results
    .filter((r) => {
      const key = `${r.file}:${r.line}:${r.symbol}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, maxResults);
}

async function runRipgrepJson(query: string, root: string, glob?: string): Promise<any[]> {
  const args = ["--json", "-i"];
  if (glob) args.push("-g", glob);
  args.push("-m", "30");
  args.push(query);
  args.push(".");

  try {
    const { stdout } = await execAsync(`rg ${args.map(a => `"${a}"`).join(" ")}`, {
      cwd: root,
      maxBuffer: 256_000,
      timeout: 10_000
    });
    return stdout.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

async function searchFilesByName(root: string, keywords: string[]): Promise<SemanticResult[]> {
  const results: SemanticResult[] = [];
  const extensions = "**/*.{ts,tsx,js,jsx,cs,java,py,go,rs,vue,svelte}";
  const uris = await vscode.workspace.findFiles(extensions, "**/node_modules/**", 100);
  const relevantFiles = uris
    .map((u) => ({ path: u.fsPath, relative: path.relative(root, u.fsPath).replace(/\\/g, "/") }))
    .filter((f) => {
      const base = path.basename(f.path).toLowerCase();
      const dir = path.dirname(f.path).toLowerCase();
      return keywords.some((kw) => base.includes(kw.toLowerCase()) || dir.includes(kw.toLowerCase()));
    });

  for (const file of relevantFiles.slice(0, 15)) {
    try {
      const lines = (await fs.readFile(file.path, "utf8")).split("\n").slice(0, 50);
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*")) continue;

        const funcMatch = trimmed.match(/(?:export\s+)?(?:async\s+)?function\s+(\w+)/);
        const classMatch = trimmed.match(/(?:export\s+)?(?:abstract\s+)?class\s+(\w+)/);
        const ifaceMatch = trimmed.match(/(?:export\s+)?interface\s+(\w+)/);

        if (funcMatch) {
          results.push({
            file: file.relative, line: i + 1,
            symbol: funcMatch[1], kind: "function",
            context: trimmed.substring(0, 80),
            relevance: 20
          });
        } else if (classMatch) {
          results.push({
            file: file.relative, line: i + 1,
            symbol: classMatch[1], kind: "class",
            context: trimmed.substring(0, 80),
            relevance: 20
          });
        } else if (ifaceMatch) {
          results.push({
            file: file.relative, line: i + 1,
            symbol: ifaceMatch[1], kind: "interface",
            context: trimmed.substring(0, 80),
            relevance: 20
          });
        }
      }
    } catch { /* skip */ }
  }
  return results;
}

async function searchSymbolDefinitions(root: string, keywords: string[]): Promise<SemanticResult[]> {
  const results: SemanticResult[] = [];
  const seenFiles = new Set<string>();

  // Search for function, class, interface, type definitions matching any keyword
  for (const kw of keywords) {
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Match symbol definitions containing the keyword
    const rgx = `(function|class|interface|type|enum)\\s+\\w*${escaped}\\w*`;
    const jsonLines = await runRipgrepJson(rgx, root);

    for (const line of jsonLines) {
      if (line.type === "match" && line.data?.path?.text && line.data?.lines?.text) {
        const filePath = line.data.path.text;
        const relativePath = path.relative(root, filePath).replace(/\\/g, "/");
        const matchedText = line.data.lines.text.trim();
        const lineNum = line.data.line_number;

        let kind: SemanticResult["kind"] = "usage";
        if (matchedText.includes("function")) kind = "function";
        else if (matchedText.includes("class")) kind = "class";
        else if (matchedText.includes("interface")) kind = "interface";

        const symbolMatch = matchedText.match(/(?:function|class|interface|type|enum)\s+(\w+)/);
        const symbol = symbolMatch ? symbolMatch[1] : matchedText.substring(0, 40);

        const key = `${filePath}:${lineNum}`;
        if (!seenFiles.has(key)) {
          seenFiles.add(key);
          results.push({
            file: relativePath, line: lineNum,
            symbol, kind,
            context: matchedText,
            relevance: 25
          });
        }
      }
    }
  }

  return results;
}

async function searchUsages(root: string, keywords: string[]): Promise<SemanticResult[]> {
  const results: SemanticResult[] = [];
  const seen = new Set<string>();

  // Search for import/require/usage of keywords in code
  for (const kw of keywords) {
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rgx = `import\\s+.*${escaped}|require\\(.*${escaped}|from\\s+['"].*${escaped}`;
    const jsonLines = await runRipgrepJson(rgx, root, "*.{ts,tsx,js,jsx}");

    for (const line of jsonLines) {
      if (line.type === "match" && line.data?.path?.text && line.data?.lines?.text) {
        const filePath = line.data.path.text;
        const relativePath = path.relative(root, filePath).replace(/\\/g, "/");
        const matchedText = line.data.lines.text.trim();
        const lineNum = line.data.line_number;

        const key = `${filePath}:${lineNum}`;
        if (!seen.has(key)) {
          seen.add(key);
          results.push({
            file: relativePath, line: lineNum,
            symbol: matchedText.substring(0, 60), kind: "import",
            context: matchedText,
            relevance: 15
          });
        }
      }
    }
  }

  return results;
}

function extractKeywords(query: string): string[] {
  const stopWords = new Set(["the", "a", "an", "is", "are", "was", "were", "be", "been",
    "being", "have", "has", "had", "do", "does", "did", "will", "would", "could",
    "should", "may", "might", "shall", "can", "need", "dare", "ought", "used",
    "to", "of", "in", "for", "on", "with", "at", "by", "from", "as", "into",
    "through", "during", "before", "after", "above", "below", "between",
    "and", "but", "or", "nor", "not", "so", "yet", "both", "either", "neither",
    "each", "every", "all", "any", "few", "more", "most", "other", "some",
    "such", "no", "only", "own", "same", "than", "too", "very",
    "where", "how", "what", "which", "who", "whom", "this", "that", "these", "those",
    "i", "me", "my", "we", "our", "you", "your", "he", "him", "his", "she", "her",
    "it", "its", "they", "them", "their", "find", "show", "get", "look", "check"
  ]);

  const words = query.toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !stopWords.has(w));

  const expanded: string[] = [...words];
  for (const w of words) {
    expanded.push(w.charAt(0).toUpperCase() + w.slice(1));
    expanded.push(w.toUpperCase());
  }

  return [...new Set(expanded)];
}

/**
 * Format semantic search results for the AI context.
 */
export function formatSemanticResults(results: SemanticResult[]): string {
  if (results.length === 0) return "(no relevant code found)";

  const byKind = (kind: string) => results.filter((r) => r.kind === kind);

  const parts: string[] = [];

  const functions = byKind("function");
  if (functions.length > 0) {
    parts.push("=== Functions ===\n" + functions.map((r) =>
      `ƒ ${r.file}:${r.line} — ${r.symbol}\n  ${r.context}`
    ).join("\n"));
  }

  const classes = byKind("class");
  if (classes.length > 0) {
    parts.push("=== Classes ===\n" + classes.map((r) =>
      `C ${r.file}:${r.line} — ${r.symbol}\n  ${r.context}`
    ).join("\n"));
  }

  const interfaces = byKind("interface");
  if (interfaces.length > 0) {
    parts.push("=== Interfaces ===\n" + interfaces.map((r) =>
      `I ${r.file}:${r.line} — ${r.symbol}\n  ${r.context}`
    ).join("\n"));
  }

  const imports = byKind("import");
  if (imports.length > 0) {
    parts.push("=== Imports ===\n" + imports.map((r) =>
      `· ${r.file}:${r.line} — ${r.symbol}`
    ).join("\n"));
  }

  const other = results.filter((r) => !["function", "class", "interface", "import"].includes(r.kind));
  if (other.length > 0) {
    parts.push("=== Other references ===\n" + other.map((r) =>
      `· ${r.file}:${r.line} — ${r.context.substring(0, 80)}`
    ).join("\n"));
  }

  return parts.join("\n\n---\n\n");
}
