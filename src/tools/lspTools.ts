import * as vscode from "vscode";

/**
 * LSP (Language Server Protocol) tools for the AI assistant.
 * These tools leverage VS Code's built-in language servers to provide
 * code intelligence: diagnostics, definitions, references, hover, symbols, code actions.
 */

export type ToolCategory = "read" | "write" | "shell";

export interface LspToolCall {
  id: string;
  tool: string;
  args: Record<string, string>;
  category: ToolCategory;
  description: string;
}

export interface LspToolResult {
  id: string;
  tool: string;
  success: boolean;
  output: string;
  truncated?: boolean;
}

// ─── Helpers ───

function getRoot(): string {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? "";
}

function resolveUri(filePath: string): vscode.Uri | null {
  const root = getRoot();
  if (!root) return null;
  if (filePath.match(/^[A-Z]:\\/i) || filePath.startsWith("/")) {
    return vscode.Uri.file(filePath);
  }
  return vscode.Uri.file(require("path").join(root, filePath));
}

function truncateOutput(output: string, maxChars = 4000): string {
  if (output.length <= maxChars) return output;
  return output.substring(0, maxChars) + `\n\n[... truncated at ${maxChars} chars]`;
}

function formatLocation(loc: vscode.Location): string {
  const filePath = vscode.workspace.asRelativePath(loc.uri);
  const range = loc.range;
  return `${filePath}:${range.start.line + 1}:${range.start.character + 1}`;
}

// ─── LSP TOOLS ───

/**
 * Get diagnostics (errors, warnings, info) for a specific file or all open files.
 */
export async function toolGetDiagnostics(filePath?: string, severity?: string): Promise<LspToolResult> {
  const id = `lsp_${Date.now()}`;
  try {
    const root = getRoot();
    if (!root) return { id, tool: "getDiagnostics", success: false, output: "Error: No workspace open." };

    const allDiagnostics: Array<{ file: string; line: number; severity: string; message: string; code: string }> = [];

    let uris: vscode.Uri[] = [];
    if (filePath) {
      const uri = resolveUri(filePath);
      if (uri) uris = [uri];
    } else {
      uris = vscode.workspace.textDocuments
        .filter((d) => !d.isUntitled && d.uri.scheme === "file")
        .map((d) => d.uri);
    }

    const severityFilter = severity ? severity.toLowerCase() : null;

    for (const uri of uris) {
      const diags = vscode.languages.getDiagnostics(uri);
      for (const d of diags) {
        let sev = "info";
        if (d.severity === vscode.DiagnosticSeverity.Error) sev = "error";
        else if (d.severity === vscode.DiagnosticSeverity.Warning) sev = "warning";
        else if (d.severity === vscode.DiagnosticSeverity.Information) sev = "info";
        else if (d.severity === vscode.DiagnosticSeverity.Hint) sev = "hint";

        if (severityFilter && sev !== severityFilter) continue;

        allDiagnostics.push({
          file: vscode.workspace.asRelativePath(uri),
          line: d.range.start.line + 1,
          severity: sev,
          message: d.message,
          code: typeof d.code === "string" ? d.code : String(d.code ?? "")
        });
      }
    }

    if (allDiagnostics.length === 0) {
      return { id, tool: "getDiagnostics", success: true, output: "(no diagnostics found)" };
    }

    const byFile = new Map<string, typeof allDiagnostics>();
    for (const d of allDiagnostics) {
      if (!byFile.has(d.file)) byFile.set(d.file, []);
      byFile.get(d.file)!.push(d);
    }

    const parts: string[] = [`Found ${allDiagnostics.length} diagnostic(s):`];
    for (const [file, diags] of byFile) {
      parts.push(`\n${file}:`);
      for (const d of diags) {
        const tag = d.severity === "error" ? "❌" : d.severity === "warning" ? "⚠️" : "ℹ️";
        parts.push(`  ${tag} L${d.line} [${d.severity.toUpperCase()}] ${d.message}${d.code ? ` (${d.code})` : ""}`);
      }
    }

    return { id, tool: "getDiagnostics", success: true, output: truncateOutput(parts.join("\n")) };
  } catch (err) {
    return { id, tool: "getDiagnostics", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Get the definition location of a symbol at a given position.
 */
export async function toolGetDefinition(filePath: string, line: number, character?: number): Promise<LspToolResult> {
  const id = `lsp_${Date.now()}`;
  try {
    const uri = resolveUri(filePath);
    if (!uri) return { id, tool: "getDefinition", success: false, output: "Error: Cannot resolve file path." };

    const pos = new vscode.Position(line - 1, (character || 1) - 1);
    const locations = await vscode.commands.executeCommand<vscode.Location[]>(
      "vscode.executeDefinitionProvider", uri, pos
    );

    if (!locations || locations.length === 0) {
      return { id, tool: "getDefinition", success: true, output: "(no definition found)" };
    }

    const output = locations.map((loc, i) => {
      const relPath = vscode.workspace.asRelativePath(loc.uri);
      const range = loc.range;
      return `${i + 1}. ${relPath}:${range.start.line + 1}:${range.start.character + 1}`;
    }).join("\n");

    return { id, tool: "getDefinition", success: true, output: `Definition(s):\n${output}` };
  } catch (err) {
    return { id, tool: "getDefinition", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Find all references to a symbol in the workspace.
 */
export async function toolGetReferences(filePath: string, line: number, character?: number): Promise<LspToolResult> {
  const id = `lsp_${Date.now()}`;
  try {
    const uri = resolveUri(filePath);
    if (!uri) return { id, tool: "getReferences", success: false, output: "Error: Cannot resolve file path." };

    const pos = new vscode.Position(line - 1, (character || 1) - 1);
    const locations = await vscode.commands.executeCommand<vscode.Location[]>(
      "vscode.executeReferenceProvider", uri, pos
    );

    if (!locations || locations.length === 0) {
      return { id, tool: "getReferences", success: true, output: "(no references found)" };
    }

    const grouped = new Map<string, string[]>();
    for (const loc of locations) {
      const relPath = vscode.workspace.asRelativePath(loc.uri);
      if (!grouped.has(relPath)) grouped.set(relPath, []);
      grouped.get(relPath)!.push(`  L${loc.range.start.line + 1}`);
    }

    const parts: string[] = [`Found ${locations.length} reference(s):`];
    for (const [file, lines] of grouped) {
      parts.push(`\n${file}:`);
      parts.push(lines.join("\n"));
    }

    return { id, tool: "getReferences", success: true, output: truncateOutput(parts.join("\n"), 3000) };
  } catch (err) {
    return { id, tool: "getReferences", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Get hover information (type signature, documentation) for a symbol.
 */
export async function toolGetHoverInfo(filePath: string, line: number, character?: number): Promise<LspToolResult> {
  const id = `lsp_${Date.now()}`;
  try {
    const uri = resolveUri(filePath);
    if (!uri) return { id, tool: "getHoverInfo", success: false, output: "Error: Cannot resolve file path." };

    const pos = new vscode.Position(line - 1, (character || 1) - 1);
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
      "vscode.executeHoverProvider", uri, pos
    );

    if (!hovers || hovers.length === 0) {
      return { id, tool: "getHoverInfo", success: true, output: "(no hover info available)" };
    }

    const parts: string[] = [];
    for (const hover of hovers) {
      for (const content of hover.contents) {
        if (content instanceof vscode.MarkdownString) {
          parts.push(content.value);
        } else if (typeof content === "string") {
          parts.push(content);
        } else if ("language" in content && "value" in content) {
          parts.push("```" + (content as any).language + "\n" + (content as any).value + "\n```");
        } else {
          parts.push(String(content));
        }
      }
    }

    return { id, tool: "getHoverInfo", success: true, output: parts.join("\n\n") || "(no hover info)" };
  } catch (err) {
    return { id, tool: "getHoverInfo", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Get all document symbols (functions, classes, variables) in a file.
 * LSP-powered, more accurate than regex-based parsing.
 */
export async function toolGetDocumentSymbols(filePath: string, query?: string): Promise<LspToolResult> {
  const id = `lsp_${Date.now()}`;
  try {
    const uri = resolveUri(filePath);
    if (!uri) return { id, tool: "getDocumentSymbols", success: false, output: "Error: Cannot resolve file path." };

    const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
      "vscode.executeDocumentSymbolProvider", uri
    );

    if (!symbols || symbols.length === 0) {
      return { id, tool: "getDocumentSymbols", success: true, output: "(no symbols found in file)" };
    }

    function formatSymbol(sym: vscode.DocumentSymbol, indent = ""): string {
      const kind = DocumentSymbolKind[sym.kind] || "symbol";
      const name = sym.name;
      const range = `L${sym.range.start.line + 1}-L${sym.range.end.line + 1}`;
      let result = `${indent}${kind} ${name} (${range})`;
      if (sym.detail) result += ` — ${sym.detail}`;
      for (const child of sym.children) {
        result += "\n" + formatSymbol(child, indent + "  ");
      }
      return result;
    }

    let output = symbols.map((s) => formatSymbol(s)).join("\n");

    // Filter by query if provided
    if (query) {
      const q = query.toLowerCase();
      const lines = output.split("\n").filter((l) => l.toLowerCase().includes(q));
      if (lines.length > 0) {
        output = lines.join("\n");
      } else {
        return { id, tool: "getDocumentSymbols", success: true, output: `(no symbols matching "${query}" found)` };
      }
    }

    return { id, tool: "getDocumentSymbols", success: true, output: truncateOutput(output, 4000) };
  } catch (err) {
    return { id, tool: "getDocumentSymbols", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

const DocumentSymbolKind: Record<number, string> = {
  1: "📦 File", 2: "📘 Module", 3: "📚 Namespace", 4: "📦 Package",
  5: "📋 Class", 6: "📋 Method", 7: "📋 Property", 8: "📖 Field",
  9: "🔗 Constructor", 10: "🔧 Enum", 11: "🔧 Interface",
  12: "ƒ Function", 13: "📌 Variable", 14: "📊 Constant",
  15: "🔗 String", 16: "🔢 Number", 17: "🔵 Boolean", 18: "🔧 Array",
  19: "📦 Object", 20: "🔑 Key", 21: "📍 Null", 22: "🔗 EnumMember",
  23: "📋 Struct", 24: "📋 Event", 25: "🔧 Operator", 26: "🔧 TypeParameter"
};

/**
 * Search for symbols across the entire workspace (LSP-powered).
 */
export async function toolGetWorkspaceSymbols(query: string): Promise<LspToolResult> {
  const id = `lsp_${Date.now()}`;
  try {
    if (!query || query.trim().length < 2) {
      return { id, tool: "getWorkspaceSymbols", success: false, output: "Error: Query must be at least 2 characters." };
    }

    const symbols = await vscode.commands.executeCommand<vscode.SymbolInformation[]>(
      "vscode.executeWorkspaceSymbolProvider", query
    );

    if (!symbols || symbols.length === 0) {
      return { id, tool: "getWorkspaceSymbols", success: true, output: `(no workspace symbols matching "${query}")` };
    }

    const limited = symbols.slice(0, 50);
    const output = limited.map((s) => {
      const relPath = vscode.workspace.asRelativePath(s.location.uri);
      const line = s.location.range.start.line + 1;
      const kind = SymbolKind[s.kind] || "symbol";
      return `${kind} ${s.name} — ${relPath}:${line}`;
    }).join("\n");

    const truncated = symbols.length > 50;
    return {
      id, tool: "getWorkspaceSymbols", success: true,
      output: output + (truncated ? `\n\n... (${symbols.length} total, showing first 50)` : "")
    };
  } catch (err) {
    return { id, tool: "getWorkspaceSymbols", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

const SymbolKind: Record<number, string> = {
  1: "📦 File", 2: "📘 Module", 3: "📚 Namespace", 4: "📦 Package",
  5: "📋 Class", 6: "📋 Method", 7: "📋 Property", 8: "📖 Field",
  9: "🔗 Constructor", 10: "🔧 Enum", 11: "🔧 Interface",
  12: "ƒ Function", 13: "📌 Variable", 14: "📊 Constant",
  15: "🔗 String", 16: "🔢 Number", 17: "🔵 Boolean", 18: "🔧 Array",
  19: "📦 Object", 20: "🔑 Key", 21: "📍 Null", 22: "🔗 EnumMember",
  23: "📋 Struct", 24: "📋 Event", 25: "🔧 Operator", 26: "🔧 TypeParameter"
};

/**
 * Get available code actions (auto-fixes) for diagnostics at a position or in a file.
 */
export async function toolGetCodeActions(filePath: string, line?: number): Promise<LspToolResult> {
  const id = `lsp_${Date.now()}`;
  try {
    const uri = resolveUri(filePath);
    if (!uri) return { id, tool: "getCodeActions", success: false, output: "Error: Cannot resolve file path." };

    const diags = vscode.languages.getDiagnostics(uri);

    if (diags.length === 0) {
      return { id, tool: "getCodeActions", success: true, output: "(no diagnostics to fix)" };
    }

    // If line specified, filter to that line
    const filteredDiags = line
      ? diags.filter((d) => d.range.start.line === line - 1)
      : diags;

    if (filteredDiags.length === 0) {
      return { id, tool: "getCodeActions", success: true, output: `(no diagnostics at line ${line})` };
    }

    const allActions: Array<{ diagnostic: string; actions: string[] }> = [];

    for (const d of filteredDiags.slice(0, 5)) {
      const context: vscode.CodeActionContext = {
        diagnostics: [d],
        only: undefined,
        triggerKind: vscode.CodeActionTriggerKind.Invoke
      };

      const actions = await vscode.commands.executeCommand<(vscode.CodeAction | vscode.Command)[]>(
        "vscode.executeCodeActionProvider", uri, d.range, context
      );

      if (actions && actions.length > 0) {
        const actionNames = actions.map((a) => {
          if (a instanceof vscode.CodeAction) return a.title;
          return (a as vscode.Command).title;
        });
        allActions.push({
          diagnostic: `L${d.range.start.line + 1}: ${d.message.substring(0, 80)}`,
          actions: actionNames
        });
      }
    }

    if (allActions.length === 0) {
      return { id, tool: "getCodeActions", success: true, output: "(no code actions available for current diagnostics)" };
    }

    const output = allActions.map((a) =>
      `For "${a.diagnostic}":\n  → ${a.actions.join("\n  → ")}`
    ).join("\n\n");

    return { id, tool: "getCodeActions", success: true, output };
  } catch (err) {
    return { id, tool: "getCodeActions", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Find implementations of a symbol (e.g., which classes implement an interface).
 */
export async function toolGetImplementations(filePath: string, line: number, character?: number): Promise<LspToolResult> {
  const id = `lsp_${Date.now()}`;
  try {
    const uri = resolveUri(filePath);
    if (!uri) return { id, tool: "getImplementations", success: false, output: "Error: Cannot resolve file path." };

    const pos = new vscode.Position(line - 1, (character || 1) - 1);
    const locations = await vscode.commands.executeCommand<vscode.Location[]>(
      "vscode.executeImplementationProvider", uri, pos
    );

    if (!locations || locations.length === 0) {
      return { id, tool: "getImplementations", success: true, output: "(no implementations found)" };
    }

    const output = locations.map((loc, i) => {
      const relPath = vscode.workspace.asRelativePath(loc.uri);
      return `${i + 1}. ${relPath}:${loc.range.start.line + 1}`;
    }).join("\n");

    return { id, tool: "getImplementations", success: true, output: `Implementation(s):\n${output}` };
  } catch (err) {
    return { id, tool: "getImplementations", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Get type definition of a symbol.
 */
export async function toolGetTypeDefinition(filePath: string, line: number, character?: number): Promise<LspToolResult> {
  const id = `lsp_${Date.now()}`;
  try {
    const uri = resolveUri(filePath);
    if (!uri) return { id, tool: "getTypeDefinition", success: false, output: "Error: Cannot resolve file path." };

    const pos = new vscode.Position(line - 1, (character || 1) - 1);
    const locations = await vscode.commands.executeCommand<vscode.Location[]>(
      "vscode.executeTypeDefinitionProvider", uri, pos
    );

    if (!locations || locations.length === 0) {
      return { id, tool: "getTypeDefinition", success: true, output: "(no type definition found)" };
    }

    const output = locations.map((loc, i) => {
      const relPath = vscode.workspace.asRelativePath(loc.uri);
      return `${i + 1}. ${relPath}:${loc.range.start.line + 1}`;
    }).join("\n");

    return { id, tool: "getTypeDefinition", success: true, output: `Type definition(s):\n${output}` };
  } catch (err) {
    return { id, tool: "getTypeDefinition", success: false, output: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// ─── LSP TOOL REGISTRY ───

export interface LspToolDefinition {
  name: string;
  description: string;
  category: ToolCategory;
  parameters: Record<string, { type: string; description: string; required: boolean }>;
}

export const LSP_TOOLS: LspToolDefinition[] = [
  {
    name: "getDiagnostics",
    description: "Get errors, warnings, and info diagnostics for a file or the whole workspace. Use to find compilation errors, lint issues, etc.",
    category: "read",
    parameters: {
      filePath: { type: "string", description: "Specific file to check (optional, checks all open files if omitted)", required: false },
      severity: { type: "string", description: "Filter by severity: 'error', 'warning', 'info', 'hint' (optional)", required: false }
    }
  },
  {
    name: "getDefinition",
    description: "Go to the definition of a symbol at a specific location. Use to find where a function, class, or variable is declared.",
    category: "read",
    parameters: {
      filePath: { type: "string", description: "File containing the symbol reference", required: true },
      line: { type: "number", description: "Line number (1-based)", required: true },
      character: { type: "number", description: "Column number (1-based, default: 1)", required: false }
    }
  },
  {
    name: "getReferences",
    description: "Find all references to a symbol across the workspace using the language server.",
    category: "read",
    parameters: {
      filePath: { type: "string", description: "File containing the symbol", required: true },
      line: { type: "number", description: "Line number (1-based)", required: true },
      character: { type: "number", description: "Column number (1-based, default: 1)", required: false }
    }
  },
  {
    name: "getHoverInfo",
    description: "Get type signature, documentation, and hover information for a symbol at a location.",
    category: "read",
    parameters: {
      filePath: { type: "string", description: "File containing the symbol", required: true },
      line: { type: "number", description: "Line number (1-based)", required: true },
      character: { type: "number", description: "Column number (1-based, default: 1)", required: false }
    }
  },
  {
    name: "getDocumentSymbols",
    description: "Get all symbols (functions, classes, interfaces, variables) in a file. Uses the language server for accuracy.",
    category: "read",
    parameters: {
      filePath: { type: "string", description: "File to scan for symbols", required: true },
      query: { type: "string", description: "Optional text filter to narrow results", required: false }
    }
  },
  {
    name: "getWorkspaceSymbols",
    description: "Search for symbols (functions, classes, interfaces) across the entire workspace using the language server. Like IDE symbol search.",
    category: "read",
    parameters: {
      query: { type: "string", description: "Symbol name or pattern to search for (min 2 chars)", required: true }
    }
  },
  {
    name: "getCodeActions",
    description: "Get available auto-fix code actions for diagnostics in a file. Use to find quick fixes for errors.",
    category: "read",
    parameters: {
      filePath: { type: "string", description: "File with diagnostics", required: true },
      line: { type: "number", description: "Specific line to get fixes for (optional)", required: false }
    }
  },
  {
    name: "getImplementations",
    description: "Find all implementations of a symbol (e.g., classes implementing an interface, overriding a method).",
    category: "read",
    parameters: {
      filePath: { type: "string", description: "File containing the symbol", required: true },
      line: { type: "number", description: "Line number (1-based)", required: true },
      character: { type: "number", description: "Column number (1-based, default: 1)", required: false }
    }
  },
  {
    name: "getTypeDefinition",
    description: "Get the type definition of a symbol (e.g., the type declaration of a variable).",
    category: "read",
    parameters: {
      filePath: { type: "string", description: "File containing the symbol", required: true },
      line: { type: "number", description: "Line number (1-based)", required: true },
      character: { type: "number", description: "Column number (1-based, default: 1)", required: false }
    }
  }
];

/**
 * Execute an LSP tool call by name.
 */
export async function executeLspTool(call: LspToolCall): Promise<LspToolResult> {
  switch (call.tool) {
    case "getDiagnostics":
      return toolGetDiagnostics(call.args.filePath, call.args.severity);
    case "getDefinition":
      return toolGetDefinition(
        call.args.filePath ?? "",
        parseInt(call.args.line ?? "1", 10),
        parseInt(call.args.character ?? "1", 10)
      );
    case "getReferences":
      return toolGetReferences(
        call.args.filePath ?? "",
        parseInt(call.args.line ?? "1", 10),
        parseInt(call.args.character ?? "1", 10)
      );
    case "getHoverInfo":
      return toolGetHoverInfo(
        call.args.filePath ?? "",
        parseInt(call.args.line ?? "1", 10),
        parseInt(call.args.character ?? "1", 10)
      );
    case "getDocumentSymbols":
      return toolGetDocumentSymbols(call.args.filePath ?? "", call.args.query);
    case "getWorkspaceSymbols":
      return toolGetWorkspaceSymbols(call.args.query ?? "");
    case "getCodeActions":
      return toolGetCodeActions(call.args.filePath ?? "", call.args.line ? parseInt(call.args.line, 10) : undefined);
    case "getImplementations":
      return toolGetImplementations(
        call.args.filePath ?? "",
        parseInt(call.args.line ?? "1", 10),
        parseInt(call.args.character ?? "1", 10)
      );
    case "getTypeDefinition":
      return toolGetTypeDefinition(
        call.args.filePath ?? "",
        parseInt(call.args.line ?? "1", 10),
        parseInt(call.args.character ?? "1", 10)
      );
    default:
      return { id: call.id, tool: call.tool, success: false, output: `Unknown LSP tool: ${call.tool}` };
  }
}

/**
 * Build system prompt section for LSP tools.
 */
export function buildLspToolsSystemPrompt(): string {
  return `═══ CODE INTELLIGENCE (LSP-powered) ═══
• getDiagnostics(filePath?, severity?) — Get errors/warnings in a file or workspace.
• getDefinition(filePath, line, character?) — Find where a symbol is declared.
• getReferences(filePath, line, character?) — Find all usages of a symbol (more accurate than grep).
• getHoverInfo(filePath, line, character?) — Get type signature + docs for a symbol.
• getDocumentSymbols(filePath, query?) — List all functions/classes/variables in a file.
• getWorkspaceSymbols(query) — Search symbols across the whole project.
• getCodeActions(filePath, line?) — Find available auto-fixes for diagnostics.
• getImplementations(filePath, line, character?) — Find implementations of interfaces/methods.
• getTypeDefinition(filePath, line, character?) — Get the type definition of a symbol.

EXAMPLE: To find what calls a function, use getReferences on the function's definition file.
To understand a symbol's type, use getHoverInfo or getTypeDefinition.
To get all symbols in a file, use getDocumentSymbols (better than reading with regex).`;
}
