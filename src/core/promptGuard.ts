import { getConfig } from "./config";
import { loadMcpConfig } from "../mcp/mcpConfig";
import { buildToolsSystemPrompt } from "../tools/builtinTools";
import * as vscode from "vscode";
import * as fs from "fs/promises";
import * as path from "path";

const ENGLISH_RULE = `You must always respond in English.
Never switch languages unless the user explicitly requests another language.
If the user writes in another language, still respond in English unless they ask you to use that language.`;

const AGENTIC_CODING_RULES = `You are an expert agentic coding assistant. Follow these rules strictly:

QUALITY RULES:
1. NEVER repeat code. Show the final version only.
2. Make minimal, targeted edits. Do not rewrite unchanged code.
3. Never include error messages, type annotations, or diagnostics in code output — just fix the code silently.
4. When fixing a type error, produce only the corrected line(s), not a lesson.
5. Output clean, compilable code. No placeholder comments, no "// Option 1" commentary.
6. If a file has diagnostics, use the getCodeActions tool to auto-fix rather than explaining the error.
7. Prefer editFile over writeFile for partial changes — it preserves context.

CONCISE OUTPUT RULES:
1. When editing, show only what changed, not the entire file.
2. After fixing errors, do not explain the fix unless asked.
3. Do not include "before" and "after" blocks — just apply the change.
4. Never output code with deliberate errors for demonstration.
5. Your response to a tool result should be the next action, not commentary.`;

async function loadProjectRules(): Promise<string> {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return "";

  const ruleFiles = [".explicitairules", ".cursorrules", ".windsurfrules", ".rules"];
  for (const file of ruleFiles) {
    try {
      const content = await fs.readFile(path.join(root, file), "utf8");
      if (content.trim()) {
        return `PROJECT RULES (from ${file} — always follow these):\n${content.trim()}`;
      }
    } catch { /* file doesn't exist, try next */ }
  }
  return "";
}

async function loadAgentsMd(): Promise<string> {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return "";

  // Also check .explicitai/AGENTS.md and .explicitai/AGENTS
  const candidates = ["AGENTS.md", "AGENTS", ".explicitai/AGENTS.md", ".explicitai/AGENTS"];
  for (const file of candidates) {
    try {
      const content = await fs.readFile(path.join(root, file), "utf8");
      if (content.trim()) {
        return `AGENTS CONTEXT (from ${file}):\n${content.trim()}`;
      }
    } catch { /* file doesn't exist, try next */ }
  }
  return "";
}

function getWorkspaceContext(): string {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || !folders.length) {
    return "WORKSPACE: No folder is open. Ask the user to open a project folder.";
  }
  const root = folders[0];
  const rootPath = root.uri.fsPath;
  const projectName = root.name;

  return `WORKSPACE CONTEXT:
You are working inside the project "${projectName}" located at: ${rootPath}
All file paths in your tools are relative to this root. You do NOT need the user to tell you the project path.
When the user says "scan the project", "look at the codebase", or "check the files" — use search, searchFiles, readSymbols, and readFile tools directly.
You already have full access to read any file in this workspace. Just use the tools.
Use search tools FIRST to find relevant files, then read them to understand the code.

CONTEXT MENTIONS: The user can type @mentions in their prompt to include extra context:
@codebase — semantic search across entire codebase (uses embeddings, best for "find code related to X")
@skill <name> — load a skill (e.g. @skill react, @skill testing). Skills are in .explicitai/skills/
@skills — list all available skills
@terminal — recent terminal errors
@workspace — project file tree
@errors — current file diagnostics
@git — uncommitted changes
@selection — selected code in the editor
Use these to get more relevant context when helping the user.`;
}

export async function buildSystemPrompt(extra?: string): Promise<string> {
  const { systemPrompt, enforceEnglish } = getConfig();
  const parts = [systemPrompt.trim()];
  if (enforceEnglish) {
    parts.push(ENGLISH_RULE);
  }
  const rules = await loadProjectRules();
  if (rules) parts.push(rules);
  const agentsMd = await loadAgentsMd();
  if (agentsMd) parts.push(agentsMd);
  parts.push(getWorkspaceContext());
  parts.push(AGENTIC_CODING_RULES);
  parts.push(buildToolsSystemPrompt());
  if (extra?.trim()) {
    parts.push(extra.trim());
  }
  return parts.filter(Boolean).join("\n\n");
}

export async function buildSystemPromptWithMcpServers(extra?: string): Promise<string> {
  const { systemPrompt, enforceEnglish } = getConfig();
  const parts = [systemPrompt.trim()];
  if (enforceEnglish) {
    parts.push(ENGLISH_RULE);
  }
  const rules = await loadProjectRules();
  if (rules) parts.push(rules);
  const agentsMd = await loadAgentsMd();
  if (agentsMd) parts.push(agentsMd);
  parts.push(getWorkspaceContext());
  parts.push(AGENTIC_CODING_RULES);
  parts.push(buildToolsSystemPrompt());

  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (root) {
    try {
      const { mcpManager } = await import("../mcp/mcpClient");
      const mcpTools = mcpManager.getAllTools();
      if (mcpTools.length > 0) {
        const toolList = mcpTools.map((t) => {
          // Build detailed parameter list from the schema
          const params = t.inputSchema?.properties
            ? Object.entries(t.inputSchema.properties).map(([k, v]) => {
                const isRequired = t.inputSchema?.required?.includes(k) ? " (required)" : "";
                return `    • ${k}${isRequired}: ${(v as any).description || v.type || "any"}`;
              }).join("\n")
            : "";

          const paramsSummary = t.inputSchema?.properties
            ? Object.entries(t.inputSchema.properties)
                .filter(([k]) => t.inputSchema?.required?.includes(k))
                .map(([k]) => k)
                .join(", ")
            : "";

          return `  • ${t.serverName}/${t.name}: ${t.description || ""}${paramsSummary ? `\n    Args: ${paramsSummary}` : ""}${params ? `\n${params}` : ""}`;
        }).join("\n");

        parts.push(
          `MCP TOOLS (from connected servers — use \`\`\`tool format with "serverName/toolName"):\n${toolList}`
        );
      }
    } catch { /* ignore */ }
  }

  if (extra?.trim()) {
    parts.push(extra.trim());
  }
  return parts.filter(Boolean).join("\n\n");
}

export const ENGLISH_RETRY_INSTRUCTION =
  "Your previous reply was not in English. Rewrite your entire answer in English only.";
