import * as vscode from "vscode";
import { ChatSession, WebviewBridge, WorkflowMode } from "../chat/chatSession";
import { ModelCategory } from "../core/config";
import { McpToolId } from "../mcp/types";
import { loadMcpConfig, saveMcpConfig, openMcpConfigInEditor } from "../mcp/mcpConfig";
import { agentRegistry, AgentConfig } from "../agents/agentRegistry";
import { threadManager } from "../threads/threadStore";
import { buildChatWebviewHtml } from "./webviewHtml";
import { getGitDiff } from "../core/gitContext";
import { exportAsMarkdown, exportAsJson } from "../core/exportConversation";
import { projectMemory } from "../core/memory";
import { planManager } from "../core/planner";
import { listSkills } from "../core/skills";

type Inbound =
  | { type: "ready" }
  | { type: "send"; prompt: string; context: string; skipPreview?: boolean; images?: string[] }
  | { type: "confirmPayload"; prompt: string; context: string }
  | { type: "cancelPayload" }
  | { type: "clear" }
  | { type: "stop" }
  | { type: "regenerate" }
  | { type: "attachSelection" }
  | { type: "attachFiles" }
  | { type: "removeFile"; id: string }
  | { type: "setModel"; category: ModelCategory; modelId?: string }
  | { type: "refreshModels" }
  | { type: "openSettings" }
  | { type: "mcpRun"; tool: McpToolId; args: Record<string, string> }
  | { type: "dropPaths"; paths: string[] }
  | { type: "setMode"; mode: WorkflowMode }
  | { type: "getThreads" }
  | { type: "switchThread"; threadId: string }
  | { type: "revertThread"; threadId: string }
  | { type: "deleteThread"; threadId: string }
  | { type: "renameThread"; threadId: string; label: string }
  | { type: "getAgents" }
  | { type: "addAgent" }
  | { type: "importAgent" }
  | { type: "selectAgent"; agentId: string }
  | { type: "removeAgent"; agentId: string }
  | { type: "openMcpConfig" }
  | { type: "toggleMcp"; key: string; value: boolean }
  | { type: "attachActiveFile" }
  | { type: "dropFiles" }
  | { type: "getMcpServers" }
  | { type: "toggleMcpServer"; serverName: string; disabled: boolean }
  | { type: "undo"; messageId?: string }
  | { type: "approveTool"; tool: string; args: Record<string, string> }
  | { type: "denyTool" }
  | { type: "applyCode"; filePath: string; code: string }
  | { type: "attachGitDiff" }
  | { type: "exportMarkdown" }
  | { type: "exportJson" }
  | { type: "newSession" }
  | { type: "compactNow" }
  | { type: "remember"; content: string; category: string; tags: string[] }
  | { type: "getMemories" }
  | { type: "forgetMemory"; id: string }
  | { type: "getPlan" }
  | { type: "createPlan"; title: string; goal: string }
  | { type: "setActivePlan"; planId: string }
  | { type: "addPlanTask"; title: string; description: string; priority: string }
  | { type: "addDetailedTask"; title: string; description: string; priority: string; storyPoints?: number; acceptanceCriteria?: string[]; dependsOn?: string[] }
  | { type: "updateTaskStatus"; taskId: string; status: string }
  | { type: "setAcceptanceCriteria"; taskId: string; criteria: string[] }
  | { type: "setStoryPoints"; taskId: string; points: number }
  | { type: "setDependencies"; taskId: string; dependsOn: string[] }
  | { type: "createSprint"; name: string; goal: string; durationDays?: number }
  | { type: "addTaskToSprint"; sprintId: string; taskId: string }
  | { type: "startSprint"; sprintId: string }
  | { type: "completeSprint"; sprintId: string }
  | { type: "addRetrospective"; wentWell: string[]; needsImprovement: string[]; actionItems: string[]; sprintId?: string }
  | { type: "getRetrospectives" }
  | { type: "autoPlan"; requirement: string }
  | { type: "approveBuiltinTool"; tool: string; args: Record<string, string> }
  | { type: "denyBuiltinTool" }
  | { type: "executeComposer" }
  | { type: "denyComposer" }
  | { type: "suggestFiles"; query: string }
  | { type: "getSkills" };

export class ChatHost {
  static current: ChatHost | undefined;
  readonly session: ChatSession;
  private currentMode: WorkflowMode | null = null;
  private activeAgentId: string | null = null;

  constructor(
    private readonly webview: vscode.Webview
  ) {
    ChatHost.current = this;
    const bridge: WebviewBridge = {
      post: (msg) => void webview.postMessage(msg)
    };
    this.session = new ChatSession(bridge);
    this.session.onResponseComplete = () => this.autoSaveCurrentThread();
    webview.onDidReceiveMessage((msg: Inbound) => this.onMessage(msg));
  }

  setHtml(extensionUri: vscode.Uri): void {
    this.webview.html = buildChatWebviewHtml(this.webview, extensionUri);
  }

  /** Called by extension when active editor changes */
  notifyActiveFile(fsPath: string, relativeName: string): void {
    this.webview.postMessage({ type: "activeFile", path: fsPath, name: relativeName });
  }

  /** Called by terminal watcher when an error is detected */
  notifyTerminalError(terminal: string, error: string): void {
    this.webview.postMessage({ type: "terminalError", terminal, error });
  }

  private getWorkspaceRoot(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  }

  private async onMessage(msg: Inbound): Promise<void> {
    const s = this.session;
    switch (msg.type) {
      case "ready":
        void s.initialize();
        // Send current active file on ready
        this.sendCurrentActiveFile();
        // Send health status
        void this.checkAndReportHealth();
        // Send agents list for @ autocomplete
        void this.sendAgents();
        break;
      case "send":
        void s.send(msg.prompt, msg.context, msg.images, msg.skipPreview);
        break;
      case "confirmPayload":
        void s.confirmPayload(msg.prompt, msg.context);
        break;
      case "clear":
        s.clear();
        this.currentMode = null;
        break;
      case "stop":
        s.stop();
        break;
      case "regenerate":
        void s.regenerate();
        break;
      case "attachSelection":
        void s.attachSelection();
        break;
      case "attachFiles":
        void s.attachFiles();
        break;
      case "removeFile":
        s.removeFile(msg.id);
        break;
      case "setModel":
        s.setModel(msg.category, msg.modelId);
        break;
      case "refreshModels":
        void s.refreshModels();
        break;
      case "openSettings":
        s.openSettings();
        break;
      case "mcpRun":
        void s.runMcpTool(msg.tool, msg.args);
        break;
      case "dropPaths":
        void this.resolveDropPaths(msg.paths);
        break;
      case "dropFiles":
        // Webview can't get file paths from drag — use file picker as fallback
        void s.attachFiles();
        break;
      case "attachActiveFile":
        void this.attachCurrentActiveFile();
        break;
      case "setMode":
        this.currentMode = msg.mode;
        // Apply mode-specific session settings
        this.session.setMode(msg.mode);
        this.autoSaveThread();
        break;
      case "getThreads":
        await this.sendThreads();
        break;
      case "switchThread":
        await this.switchToThread(msg.threadId);
        break;
      case "revertThread":
        await this.revertToThread(msg.threadId);
        break;
      case "deleteThread":
        await this.deleteThread(msg.threadId);
        break;
      case "renameThread":
        await this.renameThread(msg.threadId, msg.label);
        break;
      case "getAgents":
        await this.sendAgents();
        break;
      case "addAgent":
        await this.promptAddAgent();
        break;
      case "importAgent":
        await this.importAgentFromPath();
        break;
      case "selectAgent":
        this.activeAgentId = msg.agentId;
        await this.applyAgent(msg.agentId);
        break;
      case "removeAgent":
        await this.removeAgent(msg.agentId);
        break;
      case "openMcpConfig":
        await this.openMcpConfig();
        break;
      case "toggleMcp":
        await this.toggleMcpSetting(msg.key, msg.value);
        break;
      case "getMcpServers":
        await this.sendMcpServers();
        break;
      case "toggleMcpServer":
        await this.toggleMcpServer(msg.serverName, msg.disabled);
        break;
      case "undo":
        await this.session.undoFrom(msg.messageId);
        break;
      case "approveTool":
        void this.session.executeApprovedTool(msg.tool as McpToolId, msg.args);
        break;
      case "denyTool":
        this.webview.postMessage({ type: "toolDenied" });
        break;
      case "applyCode":
        await this.applyCodeToFile(msg.filePath, msg.code);
        break;
      case "attachGitDiff":
        await this.attachGitDiff();
        break;
      case "exportMarkdown":
        await exportAsMarkdown(this.session.getHistory());
        break;
      case "exportJson":
        await exportAsJson(this.session.getHistory());
        break;
      case "newSession":
        await this.startNewSession();
        break;
      case "compactNow":
        this.session.compactNow();
        break;
      case "remember":
        await this.rememberContext(msg.content, msg.category, msg.tags);
        break;
      case "getMemories":
        await this.sendMemories();
        break;
      case "forgetMemory":
        await this.forgetMemory(msg.id);
        break;
      case "getPlan":
        await this.sendPlan();
        break;
      case "createPlan":
        await this.createPlan(msg.title, msg.goal);
        break;
      case "setActivePlan":
        await this.setActivePlan(msg.planId);
        break;
      case "addPlanTask":
        await this.addPlanTask(msg.title, msg.description, msg.priority);
        break;
      case "addDetailedTask":
        await this.addDetailedTask(msg.title, msg.description, msg.priority, msg.storyPoints, msg.acceptanceCriteria, msg.dependsOn);
        break;
      case "updateTaskStatus":
        await this.updateTaskStatus(msg.taskId, msg.status);
        break;
      case "setAcceptanceCriteria":
        await this.setTaskAcceptanceCriteria(msg.taskId, msg.criteria);
        break;
      case "setStoryPoints":
        await this.setTaskStoryPoints(msg.taskId, msg.points);
        break;
      case "setDependencies":
        await this.setTaskDependencies(msg.taskId, msg.dependsOn);
        break;
      case "createSprint":
        await this.createSprint(msg.name, msg.goal, msg.durationDays);
        break;
      case "addTaskToSprint":
        await this.addTaskToSprint(msg.sprintId, msg.taskId);
        break;
      case "startSprint":
        await this.startSprint(msg.sprintId);
        break;
      case "completeSprint":
        await this.completeSprint(msg.sprintId);
        break;
      case "addRetrospective":
        await this.addRetrospective(msg.wentWell, msg.needsImprovement, msg.actionItems, msg.sprintId);
        break;
      case "getRetrospectives":
        await this.sendRetrospectives();
        break;
      case "autoPlan":
        await this.autoPlan(msg.requirement);
        break;
      case "approveBuiltinTool":
        void this.session.executeApprovedBuiltinTool(msg.tool, msg.args);
        break;
      case "denyBuiltinTool":
        this.webview.postMessage({ type: "builtinToolDenied" });
        break;
      case "executeComposer":
        void this.session.executeComposerPlan();
        break;
      case "denyComposer":
        this.session.clearComposerPlan();
        this.webview.postMessage({ type: "composerDenied" });
        break;
      case "suggestFiles":
        await this.suggestFiles(msg.query);
        break;
      case "getSkills":
        await this.sendSkills();
        break;
    }
  }

  private sendCurrentActiveFile(): void {
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      const fsPath = editor.document.uri.fsPath;
      const name = vscode.workspace.asRelativePath(editor.document.uri);
      this.webview.postMessage({ type: "activeFile", path: fsPath, name });
    }
  }

  private async checkAndReportHealth(): Promise<void> {
    const { getConfig } = await import("../core/config");
    const cfg = getConfig();
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      // Try the models endpoint first, fall back to a HEAD on the API URL
      const headers: Record<string, string> = {};
      if (cfg.apiKey) headers["Authorization"] = `Bearer ${cfg.apiKey}`;
      if (cfg.apiUrl.includes("openrouter.ai")) {
        headers["HTTP-Referer"] = "https://github.com/kelvin-danga/explicit-ai-assistant";
      }

      let status: "connected" | "disconnected" = "disconnected";
      let engine = "AI Engine";

      // Try models endpoint
      try {
        const res = await fetch(cfg.modelsUrl, { method: "GET", signal: controller.signal, headers });
        if (res.ok) status = "connected";
      } catch { /* models endpoint failed, try api url */ }

      // If models endpoint failed, try a lightweight request to the API URL
      if (status === "disconnected") {
        try {
          const controller2 = new AbortController();
          const timeout2 = setTimeout(() => controller2.abort(), 5000);
          const res = await fetch(cfg.apiUrl, { method: "POST", signal: controller2.signal, headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ model: cfg.defaultModel, messages: [{ role: "user", content: "hi" }], max_tokens: 1 }) });
          clearTimeout(timeout2);
          // Even a 400 means the server is reachable
          if (res.status < 500) status = "connected";
        } catch { /* truly unreachable */ }
      }

      clearTimeout(timeout);

      // Detect engine from the configured URL
      const url = cfg.apiUrl.toLowerCase();
      if (url.includes("openrouter.ai")) engine = "OpenRouter";
      else if (url.includes("openai.com")) engine = "OpenAI";
      else if (url.includes("api.groq.com")) engine = "Groq";
      else if (url.includes("api.together")) engine = "Together AI";
      else if (url.includes("api.mistral.ai")) engine = "Mistral";
      else if (url.includes("api.anthropic.com")) engine = "Anthropic";
      else if (url.includes("integrate.api.nvidia.com")) engine = "NVIDIA";
      else if (url.includes("api.deepseek.com")) engine = "DeepSeek";
      else if (url.includes("localhost:1234") || url.includes("127.0.0.1:1234")) engine = "LM Studio";
      else if (url.includes("localhost:11434") || url.includes("127.0.0.1:11434")) engine = "Ollama";
      else if (url.includes("localhost")) engine = "Local AI";
      else { try { engine = new URL(cfg.apiUrl).hostname; } catch { /* */ } }

      this.webview.postMessage({ type: "healthStatus", status, engine });
    } catch {
      this.webview.postMessage({ type: "healthStatus", status: "disconnected", engine: "AI Engine" });
    }
  }

  private async attachCurrentActiveFile(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      await this.session.attachPaths([editor.document.uri.fsPath]);
    }
  }

  /**
   * Resolve dropped paths — handles absolute paths, relative paths,
   * and bare filenames (from VS Code explorer drag which only gives the name).
   */
  private async resolveAndAttachPaths(paths: string[]): Promise<void> {
    const root = this.getWorkspaceRoot();
    const resolved: string[] = [];

    for (const p of paths) {
      const trimmed = p.trim();
      if (!trimmed) continue;

      // Already absolute
      if (trimmed.match(/^[A-Z]:\\/i) || trimmed.startsWith("/")) {
        resolved.push(trimmed);
        continue;
      }

      // Relative path — resolve from workspace root
      if (root && (trimmed.includes("/") || trimmed.includes("\\"))) {
        const path = await import("path");
        resolved.push(path.join(root, trimmed));
        continue;
      }

      // Bare filename (e.g. "chatSession.ts") — search workspace for it
      if (root && trimmed.includes(".")) {
        try {
          const uris = await vscode.workspace.findFiles(`**/${trimmed}`, "**/node_modules/**", 1);
          if (uris.length > 0) {
            resolved.push(uris[0].fsPath);
            continue;
          }
        } catch { /* fall through */ }
      }

      // Last resort: try as relative from root
      if (root) {
        const path = await import("path");
        resolved.push(path.join(root, trimmed));
      }
    }

    if (resolved.length > 0) {
      await this.session.attachPaths(resolved);

      // Auto-attach active file and selection when dropping files
      this.attachCurrentActiveFile();
      const editor = vscode.window.activeTextEditor;
      if (editor && !editor.selection.isEmpty) {
        await this.session.attachSelection();
      }
    }
  }

  /**
   * Resolve dropped file paths to relative paths and send back to webview
   * so it can insert `#path` mentions in the textarea.
   */
  private async resolveDropPaths(paths: string[]): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) {
      // No workspace — just attach directly
      if (paths.length > 0) {
        const path = await import("path");
        const absPaths = paths.filter((p) => p.match(/^[A-Z]:\\/i) || path.isAbsolute(p));
        await this.session.attachPaths(absPaths);
      }
      return;
    }

    const fileMentions: string[] = [];
    const pathMod = require("path");

    for (const p of paths) {
      const trimmed = p.trim();
      if (!trimmed) continue;

      let absPath = "";

      // Case 1: file:// URI (from OS drag or VS Code)
      if (trimmed.startsWith("file://")) {
        absPath = decodeURIComponent(trimmed.replace(/^file:\/\//i, ""));
        // Handle /C:/path on Windows: strip leading /
        if (absPath.match(/^\/[A-Z]:\/?/i)) {
          absPath = absPath.substring(1);
        }
      }
      // Case 2: Absolute Windows path (C:\...)
      else if (trimmed.match(/^[A-Z]:\\/i)) {
        absPath = trimmed;
      }
      // Case 3: Absolute Unix path (/...)
      else if (trimmed.startsWith("/")) {
        absPath = trimmed;
      }
      // Case 4: Relative path from workspace root
      else if (root && (trimmed.includes("/") || trimmed.includes("\\"))) {
        absPath = pathMod.join(root, trimmed);
      }
      // Case 5: Bare filename — search workspace
      else if (root && trimmed.includes(".")) {
        try {
          const uris = await vscode.workspace.findFiles(`**/${trimmed}`, "**/node_modules/**", 1);
          if (uris.length > 0) {
            absPath = uris[0].fsPath;
          } else {
            // Try as relative from root anyway
            absPath = pathMod.join(root, trimmed);
          }
        } catch {
          absPath = pathMod.join(root, trimmed);
        }
      }
      // Case 6: No extension, no separators — try as relative from root
      else if (root) {
        absPath = pathMod.join(root, trimmed);
      }

      if (absPath) {
        const relPath = pathMod.relative(root, absPath).replace(/\\/g, "/");
        if (relPath && !relPath.startsWith("..")) {
          fileMentions.push(relPath);
          // Also attach the file for context
          try {
            await this.session.attachPaths([absPath]);
          } catch { /* skip if file doesn't exist */ }
        }
      }
    }

    if (fileMentions.length > 0) {
      this.webview.postMessage({ type: "fileDropResolved", paths: fileMentions });
    }
  }

  private async attachGitDiff(): Promise<void> {
    const diff = await getGitDiff();
    if (!diff) {
      this.webview.postMessage({ type: "gitDiffEmpty" });
      return;
    }
    this.session.addMcpOutput("[git diff]\n" + diff);
    this.webview.postMessage({ type: "gitDiffAttached", preview: diff.substring(0, 200) });
  }

  private autoSaveThread(): void {
    const root = this.getWorkspaceRoot();
    if (!root || !this.currentMode) return;
    const history = this.session.getHistory();
    if (history.length > 0) {
      threadManager.saveSnapshot(history, this.currentMode, this.activeAgentId ?? undefined);
      void threadManager.persist(root);
    }
  }

  private async sendThreads(): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (root) await threadManager.load(root);
    const threads = threadManager.getAll();
    const active = threadManager.getActive();
    this.webview.postMessage({ type: "threads", threads, activeId: active?.id ?? null });
  }

  private async switchToThread(threadId: string): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await threadManager.load(root);
    const thread = threadManager.setActive(threadId);
    if (thread) {
      await threadManager.persist(root);
      this.session.restoreFromHistory(thread.messages);
      this.currentMode = thread.mode;
      this.webview.postMessage({ type: "threadRestored", messages: thread.messages, mode: thread.mode });
    }
  }

  private async revertToThread(threadId: string): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await threadManager.load(root);
    const messages = threadManager.revertTo(threadId);
    if (messages) {
      await threadManager.persist(root);
      const thread = threadManager.getActive();
      this.session.restoreFromHistory(messages);
      this.currentMode = thread?.mode ?? this.currentMode;
      this.webview.postMessage({ type: "threadRestored", messages, mode: thread?.mode ?? this.currentMode });
    }
  }

  private async deleteThread(threadId: string): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await threadManager.load(root);
    threadManager.deleteThread(threadId);
    await threadManager.persist(root);
    await this.sendThreads();
  }

  private async renameThread(threadId: string, label: string): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await threadManager.load(root);
    threadManager.renameThread(threadId, label);
    await threadManager.persist(root);
    await this.sendThreads();
  }

  private async sendAgents(): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (root) await agentRegistry.load(root);
    this.webview.postMessage({ type: "agents", agents: agentRegistry.getAll() });
  }

  private async sendSkills(): Promise<void> {
    const skills = await listSkills();
    this.webview.postMessage({ type: "skillsList", skills });
  }

  private async promptAddAgent(): Promise<void> {
    const name = await vscode.window.showInputBox({ prompt: "Agent name", placeHolder: "e.g. Code Reviewer" });
    if (!name) return;
    const description = await vscode.window.showInputBox({ prompt: "Agent description", placeHolder: "What does this agent do?" }) ?? "";
    const systemPrompt = await vscode.window.showInputBox({ prompt: "System prompt for this agent", placeHolder: "You are a..." }) ?? "";

    const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const agent: AgentConfig = { id, name, description, systemPrompt };

    const root = this.getWorkspaceRoot();
    if (root) {
      await agentRegistry.save(root, agent);
      await this.sendAgents();
      void vscode.window.showInformationMessage(`Agent "${name}" added.`);
    }
  }

  private async importAgentFromPath(): Promise<void> {
    const uris = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: "Import Agent(s)",
      filters: { "Agent Files": ["json", "md"], "All Files": ["*"] }
    });
    if (!uris?.length) return;

    const root = this.getWorkspaceRoot();
    if (!root) return;

    const imported = await agentRegistry.importFromPath(uris[0].fsPath, root);
    if (imported.length > 0) {
      await this.sendAgents();
      void vscode.window.showInformationMessage(`Imported ${imported.length} agent(s): ${imported.map((a) => a.name).join(", ")}`);
    } else {
      void vscode.window.showWarningMessage("No valid agent files found at that path.");
    }
  }

  private async applyAgent(agentId: string): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (root) await agentRegistry.load(root);
    const agent = agentRegistry.get(agentId);
    if (agent) {
      this.session.setAgentPrompt(agent.systemPrompt, agentId);
      void vscode.window.showInformationMessage(`Agent "${agent.name}" active.`);
    }
  }

  private async removeAgent(agentId: string): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await agentRegistry.remove(root, agentId);
    if (this.activeAgentId === agentId) {
      this.activeAgentId = null;
      this.session.setAgentPrompt(null);
    }
    await this.sendAgents();
  }

  private async openMcpConfig(): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (root) await openMcpConfigInEditor(root);
  }

  private async toggleMcpSetting(key: string, value: boolean): Promise<void> {
    const validKeys = ["mcpEnabled", "mcpFilesystem", "mcpTerminal", "mcpHttp"];
    if (!validKeys.includes(key)) return;
    const cfg = vscode.workspace.getConfiguration("explicitAI");
    await cfg.update(key, value, vscode.ConfigurationTarget.Workspace);
    const updated = {
      mcpEnabled: cfg.get<boolean>("mcpEnabled", false),
      mcpFilesystem: cfg.get<boolean>("mcpFilesystem", false),
      mcpTerminal: cfg.get<boolean>("mcpTerminal", false),
      mcpHttp: cfg.get<boolean>("mcpHttp", false)
    };
    (updated as Record<string, boolean>)[key] = value;
    this.webview.postMessage({ type: "mcpSettingsUpdated", settings: updated });
  }

  private async sendMcpServers(): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    const { mcpManager } = await import("../mcp/mcpClient");
    const config = await loadMcpConfig(root);

    // Show both config and connection status
    const servers = Object.entries(config.mcpServers).map(([name, srv]) => {
      const connected = mcpManager.getConnectedServers().find((s) => s.name === name);
      return {
        name,
        command: srv.command,
        args: srv.args || [],
        disabled: srv.disabled || false,
        connected: connected?.ready || false,
        toolCount: connected?.tools.length || 0
      };
    });
    this.webview.postMessage({ type: "mcpServers", servers });
  }

  private async toggleMcpServer(serverName: string, disabled: boolean): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    const config = await loadMcpConfig(root);
    if (config.mcpServers[serverName]) {
      config.mcpServers[serverName].disabled = disabled;
      await saveMcpConfig(root, config);
      await this.sendMcpServers();
    }
  }

  private async applyCodeToFile(filePath: string, code: string): Promise<void> {
    try {
      const root = this.getWorkspaceRoot();
      let fullPath = filePath;
      if (root && !filePath.match(/^[A-Z]:\\/i) && !filePath.startsWith("/")) {
        const path = await import("path");
        fullPath = path.join(root, filePath);
      }
      const uri = vscode.Uri.file(fullPath);

      // Try to open the existing file and do a smart insert/replace
      let doc: vscode.TextDocument;
      try {
        doc = await vscode.workspace.openTextDocument(uri);
      } catch {
        // File doesn't exist — create it with the code
        const encoder = new TextEncoder();
        await vscode.workspace.fs.writeFile(uri, encoder.encode(code));
        doc = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(doc);
        this.webview.postMessage({ type: "codeApplied", filePath, success: true });
        void vscode.window.showInformationMessage(`Created ${filePath}`);
        return;
      }

      const editor = await vscode.window.showTextDocument(doc);
      const existingContent = doc.getText();

      // Strategy: Try to find a matching section to replace, otherwise insert at cursor
      const trimmedCode = code.trim();
      const firstLine = trimmedCode.split("\n")[0].trim();

      // Check if the code block contains something that already exists (partial match for replacement)
      const matchIdx = existingContent.indexOf(firstLine);
      if (matchIdx >= 0 && trimmedCode.split("\n").length > 1) {
        // Find the range of the existing block to replace
        const startPos = doc.positionAt(matchIdx);
        // Try to find the end of the existing block by matching closing braces or line count
        const codeLines = trimmedCode.split("\n");
        const endOffset = matchIdx + this.findBlockEnd(existingContent, matchIdx, codeLines.length);
        const endPos = doc.positionAt(endOffset);
        const range = new vscode.Range(startPos, endPos);

        await editor.edit((editBuilder) => {
          editBuilder.replace(range, trimmedCode);
        });
      } else {
        // Insert at current cursor position
        const position = editor.selection.active;
        await editor.edit((editBuilder) => {
          editBuilder.insert(position, "\n" + trimmedCode + "\n");
        });
      }

      await doc.save();
      this.webview.postMessage({ type: "codeApplied", filePath, success: true });
      void vscode.window.showInformationMessage(`Applied to ${filePath}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.webview.postMessage({ type: "codeApplied", filePath, success: false, error: msg });
      void vscode.window.showErrorMessage(`Failed to apply: ${msg}`);
    }
  }

  private findBlockEnd(content: string, startIdx: number, approxLines: number): number {
    // Find approximately where the block ends based on line count from start
    let pos = startIdx;
    let linesFound = 0;
    while (pos < content.length && linesFound < approxLines) {
      if (content[pos] === "\n") linesFound++;
      pos++;
    }
    return pos - startIdx;
  }

  // --- New Session ---
  private async startNewSession(): Promise<void> {
    const root = this.getWorkspaceRoot();
    // Save current conversation as a thread before clearing
    if (root && this.currentMode) {
      const history = this.session.getHistory();
      if (history.length > 0) {
        threadManager.saveSnapshot(history, this.currentMode, this.activeAgentId ?? undefined);
        await threadManager.persist(root);
      }
    }
    // Mark that we're starting fresh (next save creates a new thread)
    threadManager.startNewThread();
    this.session.newSession();
    this.currentMode = null;
    this.webview.postMessage({ type: "newSessionStarted" });
  }

  // --- Auto-save thread after each AI response ---
  private autoSaveCurrentThread(): void {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    const history = this.session.getHistory();
    if (history.length === 0) return;
    const mode = this.currentMode || "chat";
    threadManager.saveSnapshot(history, mode, this.activeAgentId ?? undefined);
    void threadManager.persist(root);
  }

  // --- Memory ---
  private async rememberContext(content: string, category: string, tags: string[]): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await projectMemory.load(root);
    const validCategories = ["decision", "preference", "knowledge", "pattern", "warning"] as const;
    const cat = validCategories.includes(category as typeof validCategories[number])
      ? category as typeof validCategories[number]
      : "knowledge";
    projectMemory.add({ content, category: cat, source: "chat", tags });
    await projectMemory.persist(root);
    this.webview.postMessage({ type: "memoryAdded", count: projectMemory.getCount() });
  }

  private async sendMemories(): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) {
      this.webview.postMessage({ type: "memories", entries: [] });
      return;
    }
    await projectMemory.load(root);
    this.webview.postMessage({ type: "memories", entries: projectMemory.getAll() });
  }

  private async forgetMemory(id: string): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await projectMemory.load(root);
    projectMemory.remove(id);
    await projectMemory.persist(root);
    this.webview.postMessage({ type: "memories", entries: projectMemory.getAll() });
  }

  // --- Planning ---
  private async sendPlan(): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) {
      this.webview.postMessage({ type: "plan", activePlan: null, allPlans: [] });
      return;
    }
    await planManager.load(root);
    const plan = planManager.getActivePlan();
    const allPlans = planManager.getAllPlans();
    this.webview.postMessage({ type: "plan", activePlan: plan ?? null, allPlans });
  }

  private async createPlan(title: string, goal: string): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await planManager.load(root);
    const plan = planManager.createPlan(title, goal);
    await planManager.persist(root);
    this.webview.postMessage({ type: "plan", activePlan: plan, allPlans: planManager.getAllPlans() });
  }

  private async setActivePlan(planId: string): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await planManager.load(root);
    const plan = planManager.setActivePlan(planId);
    await planManager.persist(root);
    this.webview.postMessage({ type: "plan", activePlan: plan ?? null, allPlans: planManager.getAllPlans() });
  }

  private async addPlanTask(title: string, description: string, priority: string): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await planManager.load(root);
    const plan = planManager.getActivePlan();
    if (!plan) return;
    const validPriorities = ["high", "medium", "low"] as const;
    const prio = validPriorities.includes(priority as typeof validPriorities[number])
      ? priority as typeof validPriorities[number]
      : "medium";
    planManager.addTask(plan.id, title, description, prio);
    await planManager.persist(root);
    this.webview.postMessage({ type: "plan", activePlan: planManager.getActivePlan() ?? null, allPlans: planManager.getAllPlans() });
  }

  private async updateTaskStatus(taskId: string, status: string): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await planManager.load(root);
    const plan = planManager.getActivePlan();
    if (!plan) return;
    const validStatuses = ["todo", "in-progress", "done", "blocked"] as const;
    const stat = validStatuses.includes(status as typeof validStatuses[number])
      ? status as typeof validStatuses[number]
      : "todo";
    planManager.updateTaskStatus(plan.id, taskId, stat);
    await planManager.persist(root);
    this.webview.postMessage({ type: "plan", activePlan: planManager.getActivePlan() ?? null, allPlans: planManager.getAllPlans() });
  }

  // --- File Suggestions for # autocomplete ---
  private async suggestFiles(query: string): Promise<void> {
    try {
      let files: string[] = [];

      if (!query || query === "*") {
        // No query — show common source files
        const uris = await vscode.workspace.findFiles(
          "**/*.{ts,tsx,js,jsx,py,cs,java,go,rs,vue,svelte,html,css,json,yaml,yml,md,csproj,sln}",
          "**/node_modules/**", 15
        );
        files = uris.map((u) => vscode.workspace.asRelativePath(u));
      } else {
        // Strategy 1: Exact substring match (most reliable)
        const exactUris = await vscode.workspace.findFiles(`**/*${query}*`, "**/node_modules/**", 50);
        files = exactUris.map((u) => vscode.workspace.asRelativePath(u));

        // Strategy 2: If no exact matches, try case-insensitive by lowering the glob
        if (files.length === 0) {
          const lowerUris = await vscode.workspace.findFiles(`**/*${query.toLowerCase()}*`, "**/node_modules/**", 50);
          files = lowerUris.map((u) => vscode.workspace.asRelativePath(u));
        }

        // Strategy 3: If still nothing, try fuzzy glob
        if (files.length === 0 && query.length >= 3) {
          const fuzzyGlob = "**/*" + query.split("").join("*") + "*";
          const fuzzyUris = await vscode.workspace.findFiles(fuzzyGlob, "**/node_modules/**", 50);
          files = fuzzyUris.map((u) => vscode.workspace.asRelativePath(u));
        }

        // Score and sort by relevance — prefer basename matches
        if (files.length > 0) {
          files = files
            .map((f) => ({
              path: f,
              score: this.fuzzyScore(query, f)
            }))
            .sort((a, b) => b.score - a.score)
            .slice(0, 15)
            .map((f) => f.path);
        }
      }

      this.webview.postMessage({ type: "fileSuggestions", files });
    } catch {
      this.webview.postMessage({ type: "fileSuggestions", files: [] });
    }
  }

  /** Simple fuzzy scoring — higher = better match */
  private fuzzyScore(query: string, target: string): number {
    const q = query.toLowerCase();
    const t = target.toLowerCase();
    let score = 0;
    let qi = 0;
    let lastMatchIdx = -1;

    // Major bonus for matching in basename (filename without directory)
    const basename = t.split("/").pop() || t.split("\\").pop() || t;
    if (basename.includes(q)) score += 50;
    if (basename.startsWith(q)) score += 30;

    for (let ti = 0; ti < t.length && qi < q.length; ti++) {
      if (t[ti] === q[qi]) {
        score += 10;
        // Bonus for consecutive matches
        if (lastMatchIdx === ti - 1) score += 5;
        // Bonus for matching at word boundaries (after / . - _)
        if (ti === 0 || "/.-_".includes(t[ti - 1])) score += 8;
        // Bonus for matching uppercase (camelCase boundaries)
        if (target[ti] === target[ti].toUpperCase() && target[ti] !== target[ti].toLowerCase()) score += 5;
        lastMatchIdx = ti;
        qi++;
      }
    }

    // Penalize long paths (prefer shorter, more specific matches)
    score -= target.length * 0.5;
    // Bonus if all query chars were found
    if (qi === q.length) score += 20;

    return score;
  }

  // --- Agile: Detailed Tasks ---
  private async addDetailedTask(
    title: string, description: string, priority: string,
    storyPoints?: number, acceptanceCriteria?: string[], dependsOn?: string[]
  ): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await planManager.load(root);
    const plan = planManager.getActivePlan();
    if (!plan) return;
    const validPriorities = ["high", "medium", "low"] as const;
    const prio = validPriorities.includes(priority as typeof validPriorities[number])
      ? priority as typeof validPriorities[number]
      : "medium";
    planManager.addTaskWithDetails(plan.id, title, description, prio, storyPoints, acceptanceCriteria, dependsOn);
    await planManager.persist(root);
    this.webview.postMessage({ type: "plan", activePlan: planManager.getActivePlan() ?? null, allPlans: planManager.getAllPlans() });
  }

  // --- Agile: Acceptance Criteria ---
  private async setTaskAcceptanceCriteria(taskId: string, criteria: string[]): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await planManager.load(root);
    const plan = planManager.getActivePlan();
    if (!plan) return;
    planManager.setAcceptanceCriteria(plan.id, taskId, criteria);
    await planManager.persist(root);
    this.webview.postMessage({ type: "plan", activePlan: planManager.getActivePlan() ?? null, allPlans: planManager.getAllPlans() });
  }

  // --- Agile: Story Points ---
  private async setTaskStoryPoints(taskId: string, points: number): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await planManager.load(root);
    const plan = planManager.getActivePlan();
    if (!plan) return;
    planManager.setStoryPoints(plan.id, taskId, points);
    await planManager.persist(root);
    this.webview.postMessage({ type: "plan", activePlan: planManager.getActivePlan() ?? null, allPlans: planManager.getAllPlans() });
  }

  // --- Agile: Dependencies ---
  private async setTaskDependencies(taskId: string, dependsOn: string[]): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await planManager.load(root);
    const plan = planManager.getActivePlan();
    if (!plan) return;
    planManager.setDependencies(plan.id, taskId, dependsOn);
    await planManager.persist(root);
    this.webview.postMessage({ type: "plan", activePlan: planManager.getActivePlan() ?? null, allPlans: planManager.getAllPlans() });
  }

  // --- Agile: Sprint Management ---
  private async createSprint(name: string, goal: string, durationDays?: number): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await planManager.load(root);
    const plan = planManager.getActivePlan();
    if (!plan) return;
    const sprint = planManager.createSprint(plan.id, name, goal, durationDays);
    await planManager.persist(root);
    this.webview.postMessage({ type: "sprintCreated", sprint, plan: planManager.getActivePlan() ?? null });
  }

  private async addTaskToSprint(sprintId: string, taskId: string): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await planManager.load(root);
    const plan = planManager.getActivePlan();
    if (!plan) return;
    planManager.addTaskToSprint(plan.id, sprintId, taskId);
    await planManager.persist(root);
    this.webview.postMessage({ type: "plan", activePlan: planManager.getActivePlan() ?? null, allPlans: planManager.getAllPlans() });
  }

  private async startSprint(sprintId: string): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await planManager.load(root);
    const plan = planManager.getActivePlan();
    if (!plan) return;
    planManager.startSprint(plan.id, sprintId);
    await planManager.persist(root);
    this.webview.postMessage({ type: "sprintStarted", sprintId, plan: planManager.getActivePlan() ?? null });
  }

  private async completeSprint(sprintId: string): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await planManager.load(root);
    const plan = planManager.getActivePlan();
    if (!plan) return;
    const velocity = planManager.getSprintVelocity(plan.id, sprintId);
    planManager.completeSprint(plan.id, sprintId);
    await planManager.persist(root);
    this.webview.postMessage({ type: "sprintCompleted", sprintId, velocity, plan: planManager.getActivePlan() ?? null });
  }

  // --- Agile: Retrospectives ---
  private async addRetrospective(wentWell: string[], needsImprovement: string[], actionItems: string[], sprintId?: string): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await planManager.load(root);
    const plan = planManager.getActivePlan();
    if (!plan) return;
    const retro = planManager.addRetrospective(plan.id, wentWell, needsImprovement, actionItems, sprintId);
    await planManager.persist(root);
    this.webview.postMessage({ type: "retrospectiveAdded", retro });
  }

  private async sendRetrospectives(): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await planManager.load(root);
    const plan = planManager.getActivePlan();
    if (!plan) return;
    const retros = planManager.getRetrospectives(plan.id);
    this.webview.postMessage({ type: "retrospectives", entries: retros });
  }

  // --- Agile: Auto-Plan from Requirement ---
  private async autoPlan(requirement: string): Promise<void> {
    const root = this.getWorkspaceRoot();
    if (!root) return;
    await planManager.load(root);

    // Use the AI to generate a plan — send the requirement as a prompt
    const breakdown = planManager.generatePlanBreakdown(requirement);
    this.webview.postMessage({ type: "autoPlanSuggestion", requirement, suggestedTasks: breakdown.suggestedTasks });

    // Also send to the AI for a more intelligent breakdown
    const prompt = `Break down this requirement into agile tasks with story points and acceptance criteria:

"${requirement}"

For each task provide:
- Title (concise)
- Description
- Priority (high/medium/low)
- Story points (1-8, fibonacci-ish)
- Acceptance criteria (testable conditions)
- Dependencies (which tasks must be done first)

Format as a numbered list. Be specific and actionable.`;

    if (ChatHost.current) {
      void ChatHost.current.session.send(prompt, "", undefined, true);
    }
  }
}
