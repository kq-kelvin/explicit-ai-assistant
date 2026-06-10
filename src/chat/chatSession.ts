import * as vscode from "vscode";
import * as path from "path";
import { ContextBuilder } from "../core/contextBuilder";
import { AttachedFile, pickFiles, readFileFromPath, resolveAtMentions } from "../core/fileAttachments";
import { getConfig, getModelForCategory, ModelCategory } from "../core/config";
import { LLMClient, ChatMessage, ChatContentPart, getContentText } from "../core/llmClient";
import { fetchAvailableModels, ModelInfo } from "../core/modelRegistry";
import { executeMcpTool, isToolEnabled } from "../mcp/mcpExecutor";
import { McpToolId, McpToolRequest } from "../mcp/types";
import { truncateConversation, getTokenStats, estimateMessagesTokens } from "../core/tokenBudget";
import { compactConversation, needsCompacting } from "../core/compactor";
import { agentRegistry } from "../agents/agentRegistry";
import { fileTracker } from "../core/fileTracker";
import { executeBuiltinTool, ToolCall, ToolResult, BUILTIN_TOOLS } from "../tools/builtinTools";

export type WorkflowMode = "chat" | "plan" | "agent";

export interface ChatMessageRecord {
  id: string;
  role: "user" | "assistant" | "error";
  content: string;
  timestamp: number;
  model?: string;
}

export interface WebviewBridge {
  post(message: unknown): void;
}

export class ChatSession {
  private history: ChatMessageRecord[] = [];
  private conversation: ChatMessage[] = [];
  private attachedFiles: AttachedFile[] = [];
  private mcpOutputs: string[] = [];
  private modelCategory: ModelCategory = "chat";
  private selectedModel = "";
  private models: ModelInfo[] = [];
  private llm = new LLMClient();
  private generating = false;
  private agentSystemPrompt: string | null = null;
  private activeAgentId: string | null = null;
  private chainDepth = 0;
  private lastPrompt = "";
  private composerMode = false;
  private mode: WorkflowMode = "agent";

  /** Composer plan: queued tool calls for batch approval */
  private composerPlan: ToolCall[] = [];

  /** Called after each successful AI response — used for auto-saving threads */
  onResponseComplete: (() => void) | null = null;

  constructor(
    private readonly bridge: WebviewBridge
  ) {}

  async initialize(): Promise<void> {
    this.selectedModel = getModelForCategory(this.modelCategory);
    this.models = await fetchAvailableModels();
    this.conversation = [];
    this.postState();
  }

  async refreshModels(): Promise<void> {
    this.models = await fetchAvailableModels();
    this.bridge.post({ type: "models", models: this.models, selected: this.getSelectedModel() });
  }

  getSelectedModel(): string {
    if (this.selectedModel.trim()) {
      return this.selectedModel;
    }
    return getModelForCategory(this.modelCategory);
  }

  postState(): void {
    const cfg = getConfig();
    this.bridge.post({
      type: "init",
      settings: {
        streaming: cfg.streaming,
        enforceEnglish: cfg.enforceEnglish,
        showPayloadPreview: cfg.showPayloadPreview,
        mcpEnabled: cfg.mcpEnabled,
        mcpFilesystem: cfg.mcpFilesystem,
        mcpTerminal: cfg.mcpTerminal,
        mcpHttp: cfg.mcpHttp
      },
      models: this.models,
      modelCategory: this.modelCategory,
      selectedModel: this.getSelectedModel(),
      files: this.attachedFiles.map((f) => ({ id: f.id, name: f.name, path: f.fsPath })),
      messages: this.history
    });
  }

  setModel(category: ModelCategory, modelId?: string): void {
    this.modelCategory = category;
    // When switching category, use the category default if no specific model provided
    if (modelId?.trim()) {
      this.selectedModel = modelId.trim();
    } else {
      this.selectedModel = getModelForCategory(category);
    }
    this.bridge.post({
      type: "modelChanged",
      category,
      selectedModel: this.getSelectedModel(),
      models: this.models
    });
  }

  setMode(mode: WorkflowMode): void {
    this.mode = mode;
  }

  getMode(): WorkflowMode {
    return this.mode;
  }

  async attachSelection(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showInformationMessage("Select text in the editor first.");
      return;
    }
    const text = editor.document.getText(editor.selection).trim();
    if (!text) {
      return;
    }
    const name = `${vscode.workspace.asRelativePath(editor.document.uri)} (selection)`;
    this.attachedFiles.push({
      id: `sel_${Date.now()}`,
      name,
      fsPath: editor.document.uri.fsPath,
      content: text
    });
    this.postState();
  }

  async attachFiles(): Promise<void> {
    const picked = await pickFiles();
    this.attachedFiles.push(...picked);
    this.postState();
  }

  async attachPaths(paths: string[]): Promise<void> {
    for (const p of paths) {
      try {
        this.attachedFiles.push(await readFileFromPath(p));
      } catch {
        void vscode.window.showWarningMessage(`Could not attach: ${p}`);
      }
    }
    this.postState();
  }

  removeFile(id: string): void {
    this.attachedFiles = this.attachedFiles.filter((f) => f.id !== id);
    this.postState();
  }

  clear(): void {
    this.history = [];
    this.conversation = [];
    this.attachedFiles = [];
    this.mcpOutputs = [];
    this.bridge.post({ type: "cleared" });
    this.postState();
  }

  stop(): void {
    this.llm.cancel();
    this.generating = false;
    this.bridge.post({ type: "stopped" });
  }

  async runMcpTool(tool: McpToolId, args: Record<string, string>): Promise<void> {
    const req: McpToolRequest = {
      id: `mcp_${Date.now()}`,
      tool,
      args,
      description: tool
    };
    this.bridge.post({ type: "mcpRunning", tool });
    const result = await executeMcpTool(req);
    this.bridge.post({ type: "mcpDone", result });
    if (result.approved && result.output && !result.output.startsWith("(")) {
      this.mcpOutputs.push(`[${tool}]\n${result.output}`);
    }
    this.postState();
  }

  async send(prompt: string, pastedContext: string, images?: string[], _skipPreview?: boolean): Promise<void> {
    if (this.generating || !prompt.trim()) {
      return;
    }
    this.lastPrompt = prompt;

    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

    // --- Parse @agent mentions (e.g. "@planner break this into tasks") ---
    let effectivePrompt = prompt;
    let inlineAgentPrompt: string | null = null;
    const agentMention = prompt.match(/^@([\w-]+)\s+/);
    if (agentMention) {
      const agent = agentRegistry.findByMention(agentMention[1]);
      if (agent) {
        inlineAgentPrompt = agent.systemPrompt;
        effectivePrompt = prompt.slice(agentMention[0].length); // strip the @agent prefix
        this.bridge.post({ type: "agentInvoked", agentId: agent.id, agentName: agent.name });
      }
    }

    // --- Parse #file references (e.g. "#src/main.ts" or "#package.json") ---
    const hashFiles: AttachedFile[] = [];
    const hashPattern = /#([\w.\/\\-]+\.\w+)/g;
    let hashMatch: RegExpExecArray | null;
    while ((hashMatch = hashPattern.exec(prompt)) !== null) {
      const rel = hashMatch[1].replace(/\\/g, "/");
      if (root) {
        try {
          // Try exact relative path first
          const fullPath = require("path").join(root, rel);
          hashFiles.push(await readFileFromPath(fullPath));
        } catch {
          // Try workspace search for bare filename
          try {
            const uris = await vscode.workspace.findFiles(`**/${rel}`, "**/node_modules/**", 1);
            if (uris.length > 0) {
              hashFiles.push(await readFileFromPath(uris[0].fsPath));
            }
          } catch { /* skip */ }
        }
      }
    }
    if (hashFiles.length > 0) {
      // Auto-attach active file and selection when file references are used
      const editor = vscode.window.activeTextEditor;
      if (editor) {
        const alreadyAttached = hashFiles.some((f) => f.fsPath === editor.document.uri.fsPath);
        if (!alreadyAttached) {
          try {
            hashFiles.push(await readFileFromPath(editor.document.uri.fsPath));
          } catch { /* skip */ }
        }
        if (!editor.selection.isEmpty) {
          const selectedText = editor.document.getText(editor.selection);
          const name = `${vscode.workspace.asRelativePath(editor.document.uri)} (selection)`;
          hashFiles.push({
            id: `sel_${Date.now()}`,
            name,
            fsPath: editor.document.uri.fsPath,
            content: selectedText
          });
        }
      }
    }

    // --- Resolve @file mentions (existing behavior) ---
    const { files: atFiles } = await resolveAtMentions(prompt, root);
    const allFiles = [...this.attachedFiles, ...hashFiles];
    for (const f of atFiles) {
      if (!allFiles.some((x) => x.fsPath === f.fsPath)) {
        allFiles.push(f);
      }
    }

    // --- Parse @terminal mention (include recent terminal output) ---
    let extraContext = pastedContext;
    if (prompt.includes("@terminal")) {
      const { terminalWatcher } = await import("../core/terminalWatcher");
      const errors = terminalWatcher.getRecentErrors(5);
      if (errors.length > 0) {
        const terminalCtx = errors.map((e) => `[${e.terminal}] ${e.error}`).join("\n");
        extraContext += (extraContext ? "\n\n" : "") + "=== Recent terminal output ===\n" + terminalCtx;
      }
      effectivePrompt = effectivePrompt.replace(/@terminal/g, "").trim();
    }

    // --- Parse @workspace mention (include project structure) ---
    if (prompt.includes("@workspace") && root) {
      try {
        const { toolListDirectory } = await import("../tools/builtinTools");
        const tree = await toolListDirectory(".", 2);
        if (tree.success) {
          extraContext += (extraContext ? "\n\n" : "") + "=== Workspace structure ===\n" + tree.output.substring(0, 2000);
        }
      } catch { /* skip */ }
      effectivePrompt = effectivePrompt.replace(/@workspace/g, "").trim();
    }

    // --- Parse @errors mention (include current file diagnostics) ---
    if (prompt.includes("@errors")) {
      const editor = vscode.window.activeTextEditor;
      if (editor) {
        const diagnostics = vscode.languages.getDiagnostics(editor.document.uri);
        if (diagnostics.length > 0) {
          const fileName = vscode.workspace.asRelativePath(editor.document.uri);
          const diagText = diagnostics.slice(0, 10).map((d) => {
            const line = d.range.start.line + 1;
            const sev = d.severity === vscode.DiagnosticSeverity.Error ? "ERROR" : d.severity === vscode.DiagnosticSeverity.Warning ? "WARN" : "INFO";
            return `  ${sev} L${line}: ${d.message}`;
          }).join("\n");
          extraContext += (extraContext ? "\n\n" : "") + `=== Diagnostics in ${fileName} (${diagnostics.length} issues) ===\n${diagText}`;
        }
      }
      effectivePrompt = effectivePrompt.replace(/@errors/g, "").trim();
    }

    // --- Proactive context gathering: auto-fetch diagnostics when user mentions errors ---
    if (getConfig().proactiveScanning && !prompt.includes("@errors") && !prompt.includes("@git")) {
      const errorKeywords = /\b(errors?|problem|fail|broken|wrong|bug|crash|not working|doesn'?t work|issue|diagnostic)\b/i;
      if (errorKeywords.test(prompt)) {
        const editor = vscode.window.activeTextEditor;
        if (editor) {
          const diagnostics = vscode.languages.getDiagnostics(editor.document.uri);
          if (diagnostics.length > 0) {
            const fileName = vscode.workspace.asRelativePath(editor.document.uri);
            const diagText = diagnostics.slice(0, 15).map((d) => {
              const line = d.range.start.line + 1;
              const sev = d.severity === vscode.DiagnosticSeverity.Error ? "ERROR" : d.severity === vscode.DiagnosticSeverity.Warning ? "WARN" : "INFO";
              return `  ${sev} L${line}: ${d.message}`;
            }).join("\n");
            extraContext += (extraContext ? "\n\n" : "") + `=== Diagnostics in ${fileName} (${diagnostics.length} issues, auto-fetched) ===\n${diagText}`;
          }
        }
      }
    }

    // --- Parse @git mention (include uncommitted changes) ---
    if (prompt.includes("@git")) {
      try {
        const { getGitDiff } = await import("../core/gitContext");
        const diff = await getGitDiff();
        if (diff) {
          const truncatedDiff = diff.length > 2000 ? diff.substring(0, 2000) + "\n... (diff truncated)" : diff;
          extraContext += (extraContext ? "\n\n" : "") + "=== Uncommitted changes (git diff) ===\n" + truncatedDiff;
        }
      } catch { /* no git */ }
      effectivePrompt = effectivePrompt.replace(/@git/g, "").trim();
    }

    // --- Parse @selection mention (include current editor selection) ---
    if (prompt.includes("@selection")) {
      const editor = vscode.window.activeTextEditor;
      if (editor && !editor.selection.isEmpty) {
        const selectedText = editor.document.getText(editor.selection);
        const fileName = vscode.workspace.asRelativePath(editor.document.uri);
        const startLine = editor.selection.start.line + 1;
        extraContext += (extraContext ? "\n\n" : "") + `=== Selected code (${fileName}:${startLine}) ===\n\`\`\`${editor.document.languageId}\n${selectedText}\n\`\`\``;
      }
      effectivePrompt = effectivePrompt.replace(/@selection/g, "").trim();
    }

    // --- Parse @codebase mention (semantic codebase search) ---
    if (effectivePrompt.includes("@codebase")) {
      try {
        const { searchCodebase, getIndexStats } = await import("../core/codebaseIndex");
        const stats = getIndexStats();
        let query = effectivePrompt.replace(/@codebase/g, "").trim();
        if (!query || query.length < 3) query = stats.chunkCount > 0 ? "*" : effectivePrompt;
        const results = await searchCodebase(query, 8);
        if (results.length > 0) {
          const contextParts = results.map((r) =>
            `=== ${r.relativePath}:${r.startLine} (relevance: ${(r.score * 100).toFixed(0)}%) ===\n${r.content}`
          );
          extraContext += (extraContext ? "\n\n" : "") + `=== Codebase search results (${results.length} matches) ===\n${contextParts.join("\n\n")}`;
        }
      } catch { /* codebase search not available */ }
      effectivePrompt = effectivePrompt.replace(/@codebase/g, "").trim();
    }

    // --- Parse @skill mention (load skill instructions) ---
    const skillPattern = /@skill\s+(\S+)/g;
    let skillMatch: RegExpExecArray | null;
    let skillContext = "";
    while ((skillMatch = skillPattern.exec(effectivePrompt)) !== null) {
      const skillId = skillMatch[1].toLowerCase();
      try {
        const { getSkill, loadSkillInstructions } = await import("../core/skills");
        const skill = await getSkill(skillId);
        if (skill) {
          skillContext += (skillContext ? "\n\n" : "") + `═══ SKILL: ${skill.name} ═══\n${skill.instructions}`;
        }
      } catch { /* skill not available */ }
      effectivePrompt = effectivePrompt.replace(skillMatch[0], "").trim();
    }
    if (skillContext) {
      extraContext += (extraContext ? "\n\n" : "") + skillContext;
    }

    // --- Parse @skills mention (list available skills) ---
    if (effectivePrompt.includes("@skills")) {
      try {
        const { listSkills } = await import("../core/skills");
        const skills = await listSkills();
        if (skills.length > 0) {
          const skillList = skills.map((s) => `  • @skill ${s.id} — ${s.description}`).join("\n");
          extraContext += (extraContext ? "\n\n" : "") + `=== Available skills ===\n${skillList}\n\nUse @skill <name> to load a skill's instructions.`;
        }
      } catch { /* skills not available */ }
      effectivePrompt = effectivePrompt.replace(/@skills/g, "").trim();
    }

    // --- Parse @composer mention (plan-then-execute mode) ---
    // Also auto-enable composer in plan mode
    if (effectivePrompt.includes("@composer") || this.mode === "plan") {
      this.composerMode = true;
      this.composerPlan = [];
      effectivePrompt = effectivePrompt.replace(/@composer/g, "").trim();
      // Inject composer system prompt
      const composerPrompt = `You are in COMPOSER MODE. Follow these steps:

1. EXPLORE: First read all relevant files to understand the codebase.
2. PLAN: After exploring, output a clear plan listing every file you'll change and what you'll do.
3. EXECUTE: Use tool calls (writeFile, editFile, insertAt) to make ALL changes.

COMPOSER RULES:
- Plan first, then execute. Show the plan clearly before making any changes.
- Read files before editing them.
- Output the plan as a bullet list in your response, then use tools to apply.
- After all tools execute, summarize what changed.`;
      inlineAgentPrompt = (inlineAgentPrompt ? inlineAgentPrompt + "\n\n" : "") + composerPrompt;
    } else {
      this.composerMode = false;
    }

    // Record active agent for tool restriction enforcement
    if (inlineAgentPrompt) {
      this.activeAgentId = agentMention ? agentMention[1] : null;
    } else if (this.agentSystemPrompt) {
      // Agent was set via UI, keep existing activeAgentId
    } else {
      this.activeAgentId = null;
    }

    const built = await ContextBuilder.buildAsync({
      userPrompt: effectivePrompt,
      pastedContext: extraContext,
      files: allFiles,
      mcpOutputs: this.mcpOutputs,
      agentPrompt: inlineAgentPrompt ?? this.agentSystemPrompt
    });

    // Inject images as multi-part content into the last user message
    if (images && images.length > 0 && getConfig().allowImages) {
      const userMsg = built.messages[built.messages.length - 1];
      if (userMsg.role === "user") {
        const text = typeof userMsg.content === "string" ? userMsg.content : getContentText(userMsg.content);
        const parts: ChatContentPart[] = [
          { type: "text", text },
          ...images.map((img) => ({ type: "image_url" as const, image_url: { url: img, detail: "auto" as const } }))
        ];
        userMsg.content = parts;
      }
    }

    // Always send directly — no payload preview
    await this.executeGeneration(prompt, built.messages, allFiles);
  }

  async confirmPayload(prompt: string, pastedContext: string): Promise<void> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const { files: atFiles } = await resolveAtMentions(prompt, root);
    const allFiles = [...this.attachedFiles, ...atFiles];
    const built = await ContextBuilder.build({
      userPrompt: prompt,
      pastedContext,
      files: allFiles,
      mcpOutputs: this.mcpOutputs,
      agentPrompt: this.agentSystemPrompt
    });
    await this.executeGeneration(prompt, built.messages, allFiles);
  }

  async regenerate(): Promise<void> {
    if (!this.conversation.length || this.generating) {
      return;
    }
    const lastAssistantIdx = this.history.map((m) => m.role).lastIndexOf("assistant");
    if (lastAssistantIdx >= 0) {
      this.history = this.history.slice(0, lastAssistantIdx);
    }
    if (this.conversation[this.conversation.length - 1]?.role === "assistant") {
      this.conversation.pop();
    }
    this.bridge.post({ type: "regenerateStart" });
    await this.runCompletion();
  }

  /** Retry the last prompt (useful after timeout/error) */
  async retry(): Promise<void> {
    if (this.lastPrompt && !this.generating) {
      await this.send(this.lastPrompt, "");
    }
  }

  getLastPrompt(): string {
    return this.lastPrompt;
  }

  private async executeGeneration(
    displayPrompt: string,
    messages: ChatMessage[],
    files: AttachedFile[]
  ): Promise<void> {
    this.mcpOutputs = [];
    this.chainDepth = 0; // Reset chain depth for new user message
    const userMsg: ChatMessageRecord = {
      id: `u_${Date.now()}`,
      role: "user",
      content: displayPrompt,
      timestamp: Date.now()
    };
    this.history.push(userMsg);

    if (this.conversation.length === 0) {
      this.conversation = [...messages];
    } else {
      this.conversation[0] = messages[0];
      this.conversation.push(messages[messages.length - 1]);
    }
    this.attachedFiles = files;
    this.bridge.post({ type: "userMessage", message: userMsg, files: files.map((f) => f.name) });
    await this.runCompletion();
  }

  private async runCompletion(): Promise<void> {
    this.generating = true;
    const assistantId = `a_${Date.now()}`;
    const model = this.getSelectedModel();

    this.bridge.post({ type: "streamStart", id: assistantId, model });

    // Compact conversation if needed, then truncate as safety net
    let messages: ChatMessage[];
    if (needsCompacting([...this.conversation])) {
      const { compacted, droppedCount } = compactConversation([...this.conversation]);
      messages = compacted;
      if (droppedCount > 0) {
        this.bridge.post({ type: "compacted", droppedCount });
      }
    } else {
      messages = truncateConversation([...this.conversation]);
    }
    const stats = getTokenStats(messages);
    this.bridge.post({ type: "tokenStats", ...stats });

    let full = "";
    const inputTokens = estimateMessagesTokens(messages);
    let outputTokens = 0;
    const startTime = Date.now();

    // Send initial stats so the UI can show them
    this.bridge.post({ type: "streamStats", id: assistantId, inputTokens, outputTokens: 0, elapsed: 0 });

    try {
      // Higher max_tokens in agent/plan mode (AI needs space to write full files)
      const isWriteMode = this.mode === "agent" || this.mode === "plan";
      const maxTokens = isWriteMode ? Math.max(getConfig().maxTokens, 8192) : getConfig().maxTokens;

      full = await this.llm.completeWithEnglishGuard(
        {
          model,
          messages,
          stream: getConfig().streaming,
          maxTokens
        },
        getConfig().streaming
          ? {
              onToken: (chunk) => {
                full += chunk;
                outputTokens += Math.ceil(chunk.length / 3.5);
                this.bridge.post({ type: "streamDelta", id: assistantId, chunk });
                // Update token stats every ~10 tokens to avoid flooding
                if (outputTokens % 10 < 3) {
                  this.bridge.post({
                    type: "streamStats",
                    id: assistantId,
                    inputTokens,
                    outputTokens,
                    elapsed: Math.round((Date.now() - startTime) / 1000)
                  });
                }
              },
              onDone: (text) => {
                full = text;
              },
              onError: () => {}
            }
          : undefined
      );

      // Final stats
      outputTokens = Math.ceil(full.length / 3.5);
      this.bridge.post({
        type: "streamStats",
        id: assistantId,
        inputTokens,
        outputTokens,
        elapsed: Math.round((Date.now() - startTime) / 1000),
        done: true
      });

      const record: ChatMessageRecord = {
        id: assistantId,
        role: "assistant",
        content: full,
        timestamp: Date.now(),
        model
      };
      this.history.push(record);
      this.conversation.push({ role: "assistant", content: full });
      this.bridge.post({ type: "streamEnd", id: assistantId, message: record });

      // Notify host to auto-save thread
      this.onResponseComplete?.();
      this.autoCompactIfNeeded();

      // Detect and execute built-in tool calls from the response
      const toolCalls = this.detectBuiltinToolCalls(full);
      if (toolCalls.length > 0) {
        fileTracker.startCheckpoint(assistantId);
        await this.executeToolCalls(toolCalls);
        const checkpoint = fileTracker.commitCheckpoint();
        if (checkpoint && checkpoint.changes.length > 0) {
          this.bridge.post({
            type: "fileChangesTracked",
            messageId: assistantId,
            files: checkpoint.changes.map((c) => c.relativePath)
          });
        }
      } else if (this.hasIncompleteToolCall(full)) {
        // Response was cut off mid-tool-call — auto-continue
        this.bridge.post({ type: "streamStats", id: assistantId, inputTokens, outputTokens, elapsed: Math.round((Date.now() - startTime) / 1000), done: true });
        this.conversation.push({ role: "user", content: "Continue from where you left off. Complete the tool call." });
        if (this.chainDepth < 5) {
          this.chainDepth++;
          await new Promise((r) => setTimeout(r, 1000));
          await this.runCompletion();
        }
      } else {
        // Legacy MCP tool detection for terminal/http tools not covered by builtins
        const toolRequest = this.detectMcpToolRequest(full);
        if (toolRequest) {
          this.bridge.post({ type: "toolApproval", id: `tool_${Date.now()}`, tool: toolRequest.tool, args: toolRequest.args, description: toolRequest.description });
        }
      }
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      const isTimeout = text.includes("stopped") || text.includes("abort") || text.includes("timeout");

      // Save partial content if we received any tokens before the error
      if (full.trim()) {
        const partialRecord: ChatMessageRecord = {
          id: assistantId,
          role: "assistant",
          content: full + "\n\n⚠️ _(response interrupted: " + (isTimeout ? "timeout" : "error") + ")_",
          timestamp: Date.now(),
          model
        };
        this.history.push(partialRecord);
        this.conversation.push({ role: "assistant", content: full });
        this.bridge.post({ type: "streamEnd", id: assistantId, message: partialRecord });

        // Auto-save thread with partial content so nothing is lost
        this.onResponseComplete?.();
        this.autoCompactIfNeeded();
      } else {
        // No content received at all — show error
        this.history.push({
          id: assistantId,
          role: "error",
          content: text,
          timestamp: Date.now()
        });
        this.bridge.post({ type: "error", id: assistantId, text });
      }
    } finally {
      this.generating = false;
    }
  }

  getHistory(): ChatMessageRecord[] {
    return [...this.history];
  }

  async undo(): Promise<void> {
    if (this.history.length === 0) return;
    const lastRole = this.history[this.history.length - 1]?.role;
    let removedAssistantId: string | undefined;
    let removedUserPrompt = "";
    if (lastRole === "assistant" || lastRole === "error") {
      const removed = this.history.pop();
      if (removed?.role === "assistant") removedAssistantId = removed.id;
      if (this.history.length && this.history[this.history.length - 1].role === "user") {
        const userMsg = this.history.pop();
        removedUserPrompt = userMsg?.content ?? "";
      }
    } else {
      const userMsg = this.history.pop();
      removedUserPrompt = userMsg?.content ?? "";
    }
    this.conversation = this.history
      .filter((m) => m.role !== "error")
      .map((m) => ({ role: m.role as "user" | "assistant", content: m.content }));

    // Revert file changes associated with the undone message
    let revertResult: { reverted: string[]; errors: string[] } | undefined;
    if (removedAssistantId && fileTracker.hasChanges(removedAssistantId)) {
      revertResult = await fileTracker.undoCheckpoint(removedAssistantId);
    }

    this.bridge.post({ type: "undone", messages: this.history, reverted: revertResult?.reverted ?? [], lastPrompt: removedUserPrompt });
  }

  async undoFrom(messageId?: string): Promise<void> {
    if (!messageId) {
      await this.undo();
      return;
    }
    // Find the user message and remove it + everything after it
    const idx = this.history.findIndex((m) => m.id === messageId);
    if (idx < 0) {
      await this.undo();
      return;
    }

    // Collect all assistant message IDs being removed (to revert their file changes)
    const removed = this.history.slice(idx);
    const assistantIds = removed.filter((m) => m.role === "assistant").map((m) => m.id);

    // Capture the user prompt being undone (first removed message if it's a user message)
    const removedUserMsg = removed.find((m) => m.role === "user");
    const removedUserPrompt = removedUserMsg?.content ?? "";

    this.history = this.history.slice(0, idx);
    this.conversation = this.history
      .filter((m) => m.role !== "error")
      .map((m) => ({ role: m.role as "user" | "assistant", content: m.content }));

    // Revert file changes for all removed assistant messages
    const allReverted: string[] = [];
    for (const aid of assistantIds) {
      if (fileTracker.hasChanges(aid)) {
        const result = await fileTracker.undoCheckpoint(aid);
        allReverted.push(...result.reverted);
      }
    }

    this.bridge.post({ type: "undone", messages: this.history, reverted: allReverted, lastPrompt: removedUserPrompt });
  }

  restoreFromHistory(messages: ChatMessageRecord[]): void {
    this.history = [...messages];
    this.conversation = messages
      .filter((m) => m.role !== "error")
      .map((m) => ({ role: m.role as "user" | "assistant", content: m.content }));
    this.attachedFiles = [];
    this.mcpOutputs = [];
  }

  setAgentPrompt(prompt: string | null, agentId?: string): void {
    this.agentSystemPrompt = prompt;
    this.activeAgentId = agentId || null;
  }

  /**
   * PHASE 3: Get the list of tools the current agent is allowed to use.
   * Returns undefined if no agent is active or no restrictions apply.
   */
  private getAllowedAgentTools(): string[] | undefined {
    if (!this.activeAgentId) return undefined;
    try {
      const { agentRegistry } = require("../agents/agentRegistry");
      return agentRegistry.getAllowedTools(this.activeAgentId);
    } catch {
      return undefined;
    }
  }

  openSettings(): void {
    void vscode.commands.executeCommand(
      "workbench.action.openSettings",
      "@ext:local.explicit-ai-assistant"
    );
  }

  getMcpToolsEnabled(): Record<McpToolId, boolean> {
    return {
      "filesystem.readFile": isToolEnabled("filesystem.readFile"),
      "terminal.runCommand": isToolEnabled("terminal.runCommand"),
      "http.request": isToolEnabled("http.request")
    };
  }

  addMcpOutput(output: string): void {
    this.mcpOutputs.push(output);
  }

  private _lastAutoCompactTokens = 0;

  /**
   * Auto-compact if token utilization is >= 60% to prevent hallucination.
   * Uses a guard to avoid repeated compaction loops.
   */
  private autoCompactIfNeeded(): void {
    const stats = getTokenStats(this.conversation);
    const threshold = 0.6;
    if (stats.utilization >= threshold) {
      // Guard: skip if we recently compacted at a similar token count
      if (this._lastAutoCompactTokens > 0 && stats.inputTokens >= this._lastAutoCompactTokens * 0.9) {
        return;
      }
      this._lastAutoCompactTokens = stats.inputTokens;
      // Compact is synchronous, no need for await on bridge posts
      const beforeTokens = getTokenStats(this.conversation);
      const { compacted, droppedCount } = compactConversation([...this.conversation]);
      if (droppedCount > 0) {
        this.conversation = compacted;
        const afterStats = getTokenStats(this.conversation);
        const freed = beforeTokens.inputTokens - afterStats.inputTokens;
        this.bridge.post({ type: "compacted", droppedCount, freedTokens: freed, auto: true });
        this.bridge.post({ type: "tokenStats", ...afterStats });
      }
    }
  }

  /**
   * Manually compact the conversation — summarizes older messages
   * to free up context space.
   */
  compactNow(): void {
    if (this.conversation.length <= 4) {
      this.bridge.post({ type: "compactSkipped", reason: "Conversation too short to compact." });
      return;
    }
    const beforeTokens = getTokenStats(this.conversation);
    const { compacted, droppedCount } = compactConversation([...this.conversation]);
    if (droppedCount === 0) {
      this.bridge.post({ type: "compactSkipped", reason: "Nothing to compact." });
      return;
    }
    this.conversation = compacted;
    const afterStats = getTokenStats(this.conversation);
    const freed = beforeTokens.inputTokens - afterStats.inputTokens;
    this.bridge.post({ type: "compacted", droppedCount, freedTokens: freed });
    this.bridge.post({ type: "tokenStats", ...afterStats });
  }

  /**
   * Start a new session. Saves the current conversation as a thread
   * and resets to a clean state. Memory persists across sessions.
   */
  newSession(): { savedThread: boolean } {
    const hadMessages = this.history.length > 0;
    // The caller (ChatHost) is responsible for saving the thread before calling this
    this.history = [];
    this.conversation = [];
    this.attachedFiles = [];
    this.mcpOutputs = [];
    this._lastAutoCompactTokens = 0;
    this.bridge.post({ type: "cleared" });
    this.postState();
    return { savedThread: hadMessages };
  }

  /**
   * Detect if the response was cut off mid-tool-call.
   * Signs: unclosed ```tool block, or JSON that starts but doesn't close.
   */
  private hasIncompleteToolCall(text: string): boolean {
    // Check for unclosed tool/json code block
    const openBlocks = (text.match(/```(?:tool|json)/g) || []).length;
    const closeBlocks = (text.match(/```\s*$/gm) || []).length;
    if (openBlocks > closeBlocks) return true;

    // Check for partial JSON with "tool" key that doesn't close
    const lastToolMention = text.lastIndexOf('"tool"');
    if (lastToolMention > text.length - 200) {
      // "tool" mentioned near the end — check if the JSON closes
      const afterTool = text.substring(lastToolMention);
      const openBraces = (afterTool.match(/{/g) || []).length;
      const closeBraces = (afterTool.match(/}/g) || []).length;
      if (openBraces > closeBraces) return true;
    }

    // Check if response ends mid-code-block (content being generated)
    if (text.includes('"content"') && text.endsWith("\\n")) return true;

    return false;
  }

  /**
   * Truncate tool output to prevent flooding the context window.
   * Small local models (2B-7B) have limited context — we cap tool output
   * to ~2000 chars and summarize what was truncated.
   */
  private truncateToolOutput(output: string, tool: string): string {
    const maxChars = 2000; // ~570 tokens — leaves room for the model to respond
    if (output.length <= maxChars) return output;

    const lines = output.split("\n");
    const totalLines = lines.length;

    // For file reads: show first and last portions
    if (tool === "readFile") {
      const headLines = lines.slice(0, 40).join("\n");
      const tailLines = lines.slice(-10).join("\n");
      const truncated = headLines.length + tailLines.length > maxChars
        ? lines.slice(0, 30).join("\n")
        : headLines + "\n\n... (" + (totalLines - 50) + " lines omitted) ...\n\n" + tailLines;
      return truncated.substring(0, maxChars) + `\n\n[Truncated: file has ${totalLines} lines total. Use readFile with specific sections if needed.]`;
    }

    // For search/list: show first results
    if (tool === "search" || tool === "listDir" || tool === "findFiles") {
      const kept = output.substring(0, maxChars);
      const keptLines = kept.split("\n").length;
      return kept + `\n\n[Showing ${keptLines} of ${totalLines} results. Narrow your search for more specific results.]`;
    }

    // Default: hard truncate
    return output.substring(0, maxChars) + `\n\n[Output truncated at ${maxChars} chars. Total: ${output.length} chars.]`;
  }

  /**
   * Detect built-in tool calls in the AI response.
   * Supports multiple formats:
   * 1. Structured: ```tool {"tool":"name","args":{}} ```
   * 2. JSON block: ```json {"tool":"name","args":{}} ```
   * 3. Natural language: "I'll read the file at src/foo.ts"
   */
  private detectBuiltinToolCalls(text: string): ToolCall[] {
    const calls: ToolCall[] = [];

    // 1. Structured ```tool or ```json blocks
    const toolPattern = /```(?:tool|json)\s*\n?([\s\S]*?)```/g;
    let match: RegExpExecArray | null;
    while ((match = toolPattern.exec(text)) !== null) {
      this.tryParseToolCall(match[1].trim(), calls);
    }
    if (calls.length > 0) return calls;

    // 2. Unclosed tool block (model stopped after the JSON but before closing ```)
    const unclosedPattern = /```(?:tool|json)\s*\n?([\s\S]+?)$/;
    const unclosedMatch = text.match(unclosedPattern);
    if (unclosedMatch) {
      this.tryParseToolCall(unclosedMatch[1].trim(), calls);
    }
    if (calls.length > 0) return calls;

    // 3. Bare JSON object with "tool" key (model didn't use backticks)
    const bareJsonPattern = /\{\s*"tool"\s*:\s*"(\w+)"\s*,\s*"args"\s*:\s*(\{[^}]*\})\s*\}/g;
    while ((match = bareJsonPattern.exec(text)) !== null) {
      try {
        const fullJson = match[0];
        this.tryParseToolCall(fullJson, calls);
      } catch { /* skip */ }
    }
    if (calls.length > 0) return calls;

    // 4. Model-native function calling format (e.g. <|tool_call_begin|> functions.getTechStack:0 <|tool_call_argument_begin|> {})
    const nativePattern = /<\|tool_call_begin\|>\s*(?:functions\.)?(\w+)(?::\d+)?\s*<\|tool_call_argument_begin\|>\s*(\{.*?\}|null)\s*<\|tool_call_end\|>/gs;
    let nativeMatch: RegExpExecArray | null;
    while ((nativeMatch = nativePattern.exec(text)) !== null) {
      const toolName = nativeMatch[1];
      const argsRaw = nativeMatch[2];
      try {
        const parsed = argsRaw !== "null" ? JSON.parse(argsRaw) : {};
        const args: Record<string, string> = {};
        if (parsed && typeof parsed === "object") {
          for (const [k, v] of Object.entries(parsed)) {
            args[k] = String(v);
          }
        }
        calls.push({
          id: `tc_${Date.now()}_${calls.length}`,
          tool: toolName,
          args,
          category: "read", // will be fixed when looking up tool def
          description: `${toolName}: ${JSON.stringify(args)}`
        });
      } catch { /* skip unparseable args */ }
    }
    if (calls.length > 0) {
      // Fix categories by looking up tool definitions
      for (const c of calls) {
        const def = BUILTIN_TOOLS.find((t) => t.name === c.tool);
        if (def) c.category = def.category;
      }
      return calls;
    }

    // 5. Natural language detection (for models that don't produce structured output)
    const nlCalls = this.detectNaturalLanguageToolCalls(text);
    return nlCalls;
  }

  private tryParseToolCall(jsonStr: string, calls: ToolCall[]): void {
    try {
      const parsed = JSON.parse(jsonStr);
      if (parsed.tool && typeof parsed.tool === "string") {
        // Normalize args to strings (models sometimes send numbers/booleans)
        const args: Record<string, string> = {};
        if (parsed.args && typeof parsed.args === "object") {
          for (const [k, v] of Object.entries(parsed.args)) {
            args[k] = String(v);
          }
        }

        // Check if it's explicitly an MCP tool (format: "serverName/toolName")
        if (parsed.tool.includes("/")) {
          calls.push({
            id: `tc_${Date.now()}_${calls.length}`,
            tool: parsed.tool,
            args,
            category: "read",
            description: `MCP: ${parsed.tool}`
          });
          return;
        }

        // Check builtin tools first
        const toolDef = BUILTIN_TOOLS.find((t) => t.name === parsed.tool);
        if (toolDef) {
          calls.push({
            id: `tc_${Date.now()}_${calls.length}`,
            tool: parsed.tool,
            args,
            category: toolDef.category,
            description: `${parsed.tool}: ${JSON.stringify(args)}`
          });
          return;
        }

        // Not a builtin — check if any MCP server has this tool
        // Import dynamically to avoid circular deps
        try {
          const { mcpManager } = require("../mcp/mcpClient");
          const serverName = mcpManager.findToolServer(parsed.tool);
          if (serverName) {
            // Found it in an MCP server — use "server/tool" format
            calls.push({
              id: `tc_${Date.now()}_${calls.length}`,
              tool: `${serverName}/${parsed.tool}`,
              args,
              category: "read",
              description: `MCP: ${serverName}/${parsed.tool}`
            });
            return;
          }
        } catch { /* mcpManager not available */ }

        // Tool not found anywhere — still add it so the error is visible
        calls.push({
          id: `tc_${Date.now()}_${calls.length}`,
          tool: parsed.tool,
          args,
          category: "read",
          description: `Unknown tool: ${parsed.tool}`
        });
      }
    } catch {
      // Not valid JSON, skip
    }
  }

  /**
   * Detect tool calls from natural language patterns.
   * Handles cases where the model says things like:
   * - "Let me read src/main.ts"
   * - "I'll search for 'KeycloakUserDto'"
   * - "Let me look at the file structure"
   */
  private detectNaturalLanguageToolCalls(text: string): ToolCall[] {
    const calls: ToolCall[] = [];
    const lower = text.toLowerCase();

    // Detect file read requests
    const readPatterns = [
      /(?:let me|I'll|I will|going to|need to)\s+(?:read|open|look at|check|view|see)\s+(?:the\s+)?(?:file\s+)?(?:at\s+)?[`'"]*([^\s`'",\n]+\.\w+)[`'""]*/gi,
      /(?:read(?:ing)?|open(?:ing)?)\s+(?:the\s+)?(?:file\s+)?[`'"]*([^\s`'",\n]+\.\w+)[`'""]*/gi
    ];
    for (const pat of readPatterns) {
      let m: RegExpExecArray | null;
      while ((m = pat.exec(text)) !== null) {
        const filePath = m[1].trim();
        if (filePath.includes("/") || filePath.includes("\\") || filePath.match(/\.\w{1,10}$/)) {
          calls.push({
            id: `tc_${Date.now()}_${calls.length}`,
            tool: "readFile",
            args: { path: filePath },
            category: "read",
            description: `Read file: ${filePath}`
          });
        }
      }
      if (calls.length > 0) return calls;
    }

    // Detect search requests — prefer searchContext for NL patterns (gives better results)
    const searchPatterns = [
      /(?:let me|I'll|I will)\s+search\s+(?:for\s+)?[`'"]+([^`'"]+)[`'"]+/gi,
      /(?:searching|grep(?:ping)?)\s+(?:for\s+)?[`'"]+([^`'"]+)[`'"]+/gi,
      /(?:let me|I'll)\s+(?:look up|find|check)\s+(?:for\s+)?[`'"]+([^`'"]+)[`'"]+/gi,
    ];
    for (const pat of searchPatterns) {
      let m: RegExpExecArray | null;
      while ((m = pat.exec(text)) !== null) {
        calls.push({
          id: `tc_${Date.now()}_${calls.length}`,
          tool: "searchContext",
          args: { query: m[1].trim(), contextLines: "2" },
          category: "read",
          description: `Search: ${m[1].trim()}`
        });
      }
      if (calls.length > 0) return calls;
    }

    // Detect list directory requests
    const listPatterns = [
      /(?:let me|I'll)\s+(?:list|show|look at)\s+(?:the\s+)?(?:directory|folder|structure)\s*(?:of\s+)?[`'"]*([^\s`'"}\n]*)[`'""]*/gi
    ];
    for (const pat of listPatterns) {
      let m: RegExpExecArray | null;
      while ((m = pat.exec(text)) !== null) {
        calls.push({
          id: `tc_${Date.now()}_${calls.length}`,
          tool: "listDir",
          args: { path: m[1]?.trim() || "." },
          category: "read",
          description: `List directory: ${m[1]?.trim() || "."}`
        });
      }
      if (calls.length > 0) return calls;
    }

    // Detect find files requests
    const findPatterns = [
      /(?:let me|I'll)\s+find\s+(?:files?\s+)?(?:matching|named|called)\s+[`'"]*([^\s`'"}\n]+)[`'""]*/gi,
      /(?:find(?:ing)?)\s+(?:all\s+)?(?:files?\s+)?(?:matching|named|like)\s+[`'"]*([^\s`'"}\n]+)[`'""]*/gi
    ];
    for (const pat of findPatterns) {
      let m: RegExpExecArray | null;
      while ((m = pat.exec(text)) !== null) {
        const pattern = m[1].trim();
        calls.push({
          id: `tc_${Date.now()}_${calls.length}`,
          tool: "searchFiles",
          args: { query: pattern },
          category: "read",
          description: `Find files: ${pattern}`
        });
      }
      if (calls.length > 0) return calls;
    }

    // Detect "show me the structure" / "list symbols" patterns
    if (lower.includes("symbols") && (lower.includes("file") || lower.includes("class") || lower.includes("function"))) {
      const fileMatch = text.match(/(?:in|of|from)\s+[`'"]*([^\s`'"}\n]+\.[a-z]+)[`'""]*/i);
      if (fileMatch) {
        calls.push({
          id: `tc_${Date.now()}_${calls.length}`,
          tool: "readSymbols",
          args: { path: fileMatch[1].trim() },
          category: "read",
          description: `Read symbols: ${fileMatch[1].trim()}`
        });
      }
    }

    return calls;
  }

  /**
   * Execute detected tool calls.
   * In agent mode: ALL tools auto-execute (reads + writes) with undo tracking.
   * In plan mode: reads auto-execute, writes queue for plan approval.
   * In chat mode: reads execute, writes are blocked.
   */
  private async executeToolCalls(calls: ToolCall[]): Promise<void> {
    const mode = this.mode;
    const isWriteAllowed = mode === "agent" || mode === "plan";
    const maxChainDepth = 10;
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

    // PHASE 3: Run independent read tools in parallel for faster execution
    const readCalls = calls.filter((c) => c.category === "read" && !c.tool.includes("/"));
    const writeCalls = calls.filter((c) => c.category !== "read" || c.tool.includes("/"));

    // Check tool restrictions for the active agent
    const allowedTools = this.getAllowedAgentTools();
    const filterRestricted = (c: ToolCall): boolean => {
      if (!allowedTools) return true; // no restrictions
      return allowedTools.includes(c.tool);
    };
    const filteredReadCalls = readCalls.filter(filterRestricted);
    const filteredWriteCalls = writeCalls.filter(filterRestricted);

    // Execute all read calls in parallel
    if (filteredReadCalls.length > 0) {
      const readResults = await Promise.allSettled(
        readCalls.map(async (call) => {
          this.bridge.post({ type: "toolExecuting", tool: call.tool, args: call.args });
          const result = await executeBuiltinTool(call);
          this.bridge.post({ type: "builtinToolResult", result });
          const truncatedOutput = this.truncateToolOutput(result.output, call.tool);
          return { call, result, truncatedOutput };
        })
      );

      for (const settled of readResults) {
        if (settled.status === "fulfilled") {
          const { call, truncatedOutput } = settled.value;
          this.conversation.push({
            role: "user",
            content: `[Tool result: ${call.tool}]\n${truncatedOutput}`
          });
          this.mcpOutputs.push(`[${call.tool}]\n${truncatedOutput}`);
        }
      }
    }

    // Execute MCP and write calls sequentially (MCP needs ordering, writes need approval)
    for (const call of filteredWriteCalls) {
      if (call.tool.includes("/")) {
        const [serverName, toolName] = call.tool.split("/", 2);
        this.bridge.post({ type: "toolExecuting", tool: call.tool, args: call.args });
        try {
          const { mcpManager } = await import("../mcp/mcpClient");
          const output = await mcpManager.callTool(serverName, toolName, call.args);
          const truncatedOutput = this.truncateToolOutput(output, call.tool);
          this.bridge.post({ type: "builtinToolResult", result: { id: call.id, tool: call.tool, success: true, output: truncatedOutput } });
          this.conversation.push({ role: "user", content: `[MCP tool result: ${call.tool}]\n${truncatedOutput}` });
          this.mcpOutputs.push(`[${call.tool}]\n${truncatedOutput}`);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          this.bridge.post({ type: "builtinToolResult", result: { id: call.id, tool: call.tool, success: false, output: errMsg } });
          this.conversation.push({ role: "user", content: `[MCP tool error: ${call.tool}] ${errMsg}` });
        }
        continue;
      }

      // --- Chat mode: block all write/shell tools ---
      if (mode === "chat" && (call.category === "write" || call.category === "shell")) {
        this.bridge.post({
          type: "builtinToolResult",
          result: { id: call.id, tool: call.tool, success: false, output: `Writes are disabled in chat mode. Switch to Plan or Agent mode to make changes.` }
        });
        this.conversation.push({
          role: "user",
          content: `[Tool blocked: ${call.tool}] Writes disabled in chat mode.`
        });
        continue;
      }

      // --- Plan mode: queue writes for composer or ask approval ---
      if (mode === "plan" && call.category === "write") {
        if (this.composerMode) {
          this.composerPlan.push(call);
          this.conversation.push({
            role: "user",
            content: `[Composer queued: ${call.tool}] ${call.description || JSON.stringify(call.args)}`
          });
          this.mcpOutputs.push(`[${call.tool}] queued`);
          continue;
        }
        // Not in composer mode — ask for approval
        this.bridge.post({
          type: "builtinToolApproval",
          id: call.id,
          tool: call.tool,
          args: call.args,
          category: call.category,
          description: call.description
        });
        return;
      }

      // --- Agent mode: auto-execute writes with tracking ---
      if (mode === "agent" && call.category === "write") {
        // PHASE 3: Auto-retry with heuristic fixes
        this.bridge.post({ type: "toolExecuting", tool: call.tool, args: call.args });

        // Snapshot original content for diff preview
        const snapshot = await this.snapshotFile(call);

        const result = await this.executeWithRetry(call);
        this.bridge.post({ type: "builtinToolResult", result });
        const truncatedOutput = this.truncateToolOutput(result.output, call.tool);
        this.conversation.push({
          role: "user",
          content: `[Tool result: ${call.tool}]\n${truncatedOutput}`
        });
        this.mcpOutputs.push(`[${call.tool}]\n${truncatedOutput}`);

        // Show diff preview after write success
        if (result.success && (call.tool === "writeFile" || call.tool === "editFile")) {
          await this.showDiffPreview(call, snapshot);
        }

        // Self-healing: after write, silently fix diagnostics
        if (result.success && getConfig().selfHealing) {
          const filePath = call.args.path;
          if (typeof filePath === "string" && root) {
            await this.autoFixDiagnostics(filePath, root);
          }
        }
        continue;
      }

      // Shell commands: allow in plan/agent, but block in chat mode
      if (call.category === "shell") {
        if (mode === "chat") {
          this.bridge.post({
            type: "builtinToolResult",
            result: { id: call.id, tool: call.tool, success: false, output: `Shell commands are disabled in chat mode. Switch to Plan or Agent mode.` }
          });
          continue;
        }
        this.bridge.post({ type: "toolExecuting", tool: call.tool, args: call.args });
        const result = await executeBuiltinTool(call);
        this.bridge.post({ type: "builtinToolResult", result });
        const truncatedOutput = this.truncateToolOutput(result.output, call.tool);
        this.conversation.push({
          role: "user",
          content: `[Tool result: ${call.tool}]\n${truncatedOutput}`
        });
        this.mcpOutputs.push(`[${call.tool}]\n${truncatedOutput}`);
      } else {
        this.bridge.post({
          type: "builtinToolApproval",
          id: call.id,
          tool: call.tool,
          args: call.args,
          category: call.category,
          description: call.description
        });
        return;
      }
    }

    // Auto-continue
    if (this.composerMode && this.chainDepth >= maxChainDepth - 1) {
      // Composer mode: after the last chain step, show the plan
      this.chainDepth = 0;
      if (this.composerPlan.length > 0) {
        this.bridge.post({
          type: "composerPlan",
          plan: this.composerPlan.map((c) => ({
            tool: c.tool,
            args: c.args,
            description: c.description
          }))
        });
        // Push plan summary to conversation
        const fileList = this.composerPlan
          .map((c) => `  • ${c.tool}: ${c.args.path || "?"}`)
          .join("\n");
        this.conversation.push({
          role: "user",
          content: `[Composer plan: ${this.composerPlan.length} change(s)]\n${fileList}`
        });
      }
      return;
    }

    if (this.chainDepth < maxChainDepth) {
      this.chainDepth++;
      await new Promise((r) => setTimeout(r, 1000));
      await this.runCompletion();
    } else {
      this.chainDepth = 0;
      this.bridge.post({ type: "chainLimitReached" });
    }
  }

  /**
   * PHASE 3: Execute a tool call with automatic retry for common failures.
   * Currently handles: file not found → try alternative paths/extensions.
   */
  private async executeWithRetry(call: ToolCall, maxRetries = 2): Promise<ToolResult> {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const result = await executeBuiltinTool(call);

      // If successful, return immediately
      if (result.success) return result;

      const errMsg = result.output.toLowerCase();

      // Retry 1: File not found — try common extensions
      if (attempt === 0 && call.tool === "readFile" && (errMsg.includes("enoent") || errMsg.includes("not found"))) {
        const path = call.args.path || "";
        if (!path.includes(".")) {
          const extensions = [".ts", ".tsx", ".js", ".jsx", ".cs", ".java", ".py", ".go", ".rs", ".json"];
          for (const ext of extensions) {
            call.args.path = path + ext;
            const retryResult = await executeBuiltinTool(call);
            if (retryResult.success) return retryResult;
          }
        }
        // Split the file path and check alternative directories
        const parts = path.replace(/\\/g, "/").split("/");
        const filename = parts[parts.length - 1];
        if (filename) {
          const { toolSearchFiles } = await import("../tools/builtinTools");
          const searchResult = await toolSearchFiles(filename);
          if (searchResult.success && searchResult.output !== `No files matching "${filename}" found.`) {
            const foundFile = searchResult.output.split("\n")[0]?.split("  (score:")[0]?.trim();
            if (foundFile) {
              call.args.path = foundFile;
              const retryResult = await executeBuiltinTool(call);
              if (retryResult.success) return retryResult;
            }
          }
        }
        call.args.path = path; // restore original
      }

      // Retry 2: editFile text not found — try trimming whitespace
      if (attempt === 1 && call.tool === "editFile" && errMsg.includes("could not find the text")) {
        const oldText = call.args.oldText || "";
        const trimmed = oldText.split("\n").map((l) => l.trimEnd()).join("\n");
        if (trimmed !== oldText) {
          call.args.oldText = trimmed;
          continue;
        }
        // Try with leading/trailing whitespace trimmed
        const heavilyTrimmed = oldText.trim();
        if (heavilyTrimmed !== oldText) {
          call.args.oldText = heavilyTrimmed;
          continue;
        }
      }

      // No more retry strategies for this error
      break;
    }
    return executeBuiltinTool(call); // final attempt with original args
  }

  /**
   * Self-healing: fetch diagnostics for a file and attempt to auto-fix using code actions.
   * Returns the number of diagnostics that were fixed.
   */
  private async autoFixDiagnostics(relPath: string, root: string): Promise<number> {
    try {
      const fullPath = path.join(root, relPath);
      const uri = vscode.Uri.file(fullPath);
      const diagnostics = vscode.languages.getDiagnostics(uri)
        .filter((d) => d.severity === vscode.DiagnosticSeverity.Error);

      if (diagnostics.length === 0) return 0;

      let fixedCount = 0;
      for (const d of diagnostics.slice(0, 5)) {
        const context: vscode.CodeActionContext = {
          diagnostics: [d],
          only: undefined,
          triggerKind: vscode.CodeActionTriggerKind.Invoke
        };
        const actions = await vscode.commands.executeCommand<(vscode.CodeAction | vscode.Command)[]>(
          "vscode.executeCodeActionProvider", uri, d.range, context
        );

        if (!actions || actions.length === 0) continue;

        // Prefer quick-fix actions (isPreferred or title starts with "Fix")
        const fixAction = actions.find((a) => {
          if (a instanceof vscode.CodeAction) {
            return a.isPreferred || a.kind === vscode.CodeActionKind.QuickFix || a.title.toLowerCase().startsWith("fix");
          }
          return false;
        }) ?? actions[0];

        if (fixAction instanceof vscode.CodeAction && fixAction.edit) {
          const editApplied = await vscode.workspace.applyEdit(fixAction.edit);
          if (editApplied) fixedCount++;
        } else if ("command" in fixAction && typeof fixAction.command === "string") {
          // It's a vscode.Command — execute directly
          try {
            const cmd = fixAction as vscode.Command;
            await vscode.commands.executeCommand(cmd.command, ...(cmd.arguments ?? []));
            fixedCount++;
          } catch { /* skip failed commands */ }
        }
      }
      return fixedCount;
    } catch {
      return 0;
    }
  }

  /**
   * Snapshot file content before a write tool for diff preview.
   */
  private async snapshotFile(call: ToolCall): Promise<string | null> {
    const filePath = call.args.path;
    if (typeof filePath !== "string") return null;
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) return null;
    try {
      const fullPath = path.join(root, filePath);
      const uri = vscode.Uri.file(fullPath);
      const doc = await vscode.workspace.openTextDocument(uri);
      return doc.getText();
    } catch {
      return ""; // new file
    }
  }

  /**
   * Show a VS Code diff preview after a write/edit operation.
   */
  private async showDiffPreview(call: ToolCall, originalContent: string | null): Promise<void> {
    if (originalContent === null) return;
    const filePath = call.args.path;
    if (typeof filePath !== "string") return;
    const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) return;

    try {
      const fullPath = path.join(root, filePath);
      const uri = vscode.Uri.file(fullPath);
      const doc = await vscode.workspace.openTextDocument(uri);
      const newContent = doc.getText();

      if (originalContent === newContent) return; // nothing changed

      const { showDiff } = await import("../core/diffPreview");
      const relativePath = vscode.workspace.asRelativePath(uri);
      await showDiff({
        filePath: fullPath,
        relativePath,
        originalContent,
        proposedContent: newContent,
        isNew: originalContent === ""
      });
    } catch { /* diff preview best-effort */ }
  }

  /**
   * Execute an approved built-in tool (called from UI after user approves).
   */
  async executeApprovedBuiltinTool(tool: string, args: Record<string, string>): Promise<void> {
    const toolDef = BUILTIN_TOOLS.find((t) => t.name === tool);
    if (!toolDef) return;

    const call: ToolCall = {
      id: `tc_${Date.now()}`,
      tool,
      args,
      category: toolDef.category,
      description: `${tool}: ${JSON.stringify(args)}`
    };

    // Track file changes for undo
    const lastAssistant = this.history.filter((m) => m.role === "assistant").pop();
    const isWrite = toolDef.category === "write";
    let snapshot: string | null = null;

    if (isWrite) {
      fileTracker.startCheckpoint(lastAssistant?.id ?? "");
      // Snapshot for diff preview
      if (tool === "writeFile" || tool === "editFile") {
        const fp = args.path;
        if (typeof fp === "string") {
          const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          if (root) {
            try {
              const uri = vscode.Uri.file(path.join(root, fp));
              const doc = await vscode.workspace.openTextDocument(uri);
              snapshot = doc.getText();
            } catch {
              snapshot = "";
            }
          }
        }
      }
    }

    this.bridge.post({ type: "toolExecuting", tool, args });
    const result = await executeBuiltinTool(call);
    this.bridge.post({ type: "builtinToolResult", result });

    // Show diff preview after write
    if (result.success && snapshot !== null) {
      await this.showDiffPreview(call, snapshot);
    }

    // Commit file change tracking
    if (lastAssistant && toolDef.category === "write") {
      const checkpoint = fileTracker.commitCheckpoint();
      if (checkpoint && checkpoint.changes.length > 0) {
        this.bridge.post({
          type: "fileChangesTracked",
          messageId: lastAssistant.id,
          files: checkpoint.changes.map((c) => c.relativePath)
        });
      }
    }

    // Add to conversation context — truncate for small models
    const truncatedOutput = this.truncateToolOutput(result.output, tool);
    this.conversation.push({
      role: "user",
      content: `[Tool result: ${tool}]\n${truncatedOutput}`
    });
    this.mcpOutputs.push(`[${tool}]\n${truncatedOutput}`);

    // Self-healing after approved write tools
    if (result.success && toolDef.category === "write" && getConfig().selfHealing) {
      const filePath = args.path;
      if (typeof filePath === "string") {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (root) {
          await this.autoFixDiagnostics(filePath, root);
        }
      }
    }

    // Continue the conversation with the tool result
    await this.runCompletion();
  }

  /**
   * Detect MCP-specific tool requests (terminal, HTTP) from AI response.
   * File reads are handled by detectNaturalLanguageToolCalls via builtins.
   */
  private detectMcpToolRequest(text: string): { tool: McpToolId; args: Record<string, string>; description: string } | null {
    const lower = text.toLowerCase();

    // Detect terminal/command requests
    const cmdPatterns = [
      /(?:run|execute|terminal\.runcommand)[:\s]*[`'"]*([^`'"}\n]+)[`'""]*/i,
      /(?:I'll run|Let me run|Running)[:\s]*[`'"]*([^`'"}\n]+)[`'""]*/i,
      /command[:\s]*[`'"]*([^`'"}\n]+)[`'""]*/i
    ];
    for (const pat of cmdPatterns) {
      const m = text.match(pat);
      if (m && m[1] && (lower.includes("terminal") || lower.includes("run") || lower.includes("command") || lower.includes("execute"))) {
        return { tool: "terminal.runCommand", args: { command: m[1].trim() }, description: `Run command: ${m[1].trim()}` };
      }
    }

    // Detect HTTP requests
    const httpPatterns = [
      /(?:http\.request|make a (?:get|post|put|delete) request)[:\s]*[`'"]*([^\s`'"}\n]+)[`'""]*/i,
      /(?:fetch|request|GET|POST|PUT|DELETE)\s+(https?:\/\/[^\s`'"}\n]+)/i
    ];
    for (const pat of httpPatterns) {
      const m = text.match(pat);
      if (m && m[1]) {
        const url = m[1].trim();
        const methodMatch = text.match(/\b(GET|POST|PUT|DELETE|PATCH)\b/i);
        const method = methodMatch ? methodMatch[1].toUpperCase() : "GET";
        return { tool: "http.request", args: { url, method }, description: `HTTP ${method} ${url}` };
      }
    }

    return null;
  }

  async clearComposerPlan(): Promise<void> {
    this.composerPlan = [];
    this.composerMode = false;
    this.bridge.post({ type: "composerDenied" });
  }

  async executeComposerPlan(): Promise<void> {
    const plan = [...this.composerPlan];
    this.composerPlan = [];
    this.composerMode = false;

    for (const call of plan) {
      this.bridge.post({ type: "toolExecuting", tool: call.tool, args: call.args });
      const snapshot = await this.snapshotFile(call);
      const result = await this.executeWithRetry(call);
      this.bridge.post({ type: "builtinToolResult", result });
      const truncatedOutput = this.truncateToolOutput(result.output, call.tool);
      this.conversation.push({
        role: "user",
        content: `[Tool result: ${call.tool}]\n${truncatedOutput}`
      });
      this.mcpOutputs.push(`[${call.tool}]\n${truncatedOutput}`);

      // Show diff preview after each write
      if (result.success && snapshot !== null) {
        await this.showDiffPreview(call, snapshot);
      }

      // Self-healing
      if (result.success && getConfig().selfHealing) {
        const filePath = call.args.path;
        if (typeof filePath === "string") {
          const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
          if (root) await this.autoFixDiagnostics(filePath, root);
        }
      }
    }

    // Continue after plan execution
    await this.runCompletion();
  }

  async executeApprovedTool(tool: McpToolId, args: Record<string, string>): Promise<void> {
    const req: McpToolRequest = {
      id: `mcp_${Date.now()}`,
      tool,
      args,
      description: tool
    };
    // Execute directly (user already approved via the popup)
    let output: string;
    try {
      const result = await executeMcpTool(req);
      output = result.output;
      if (result.approved && output && !output.startsWith("(")) {
        this.mcpOutputs.push(`[${tool}]\n${output}`);
      }
    } catch (err) {
      output = `Error: ${err instanceof Error ? err.message : String(err)}`;
    }
    this.bridge.post({ type: "toolResult", tool, output });
    this.postState();
  }
}
