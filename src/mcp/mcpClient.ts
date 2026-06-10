import * as child_process from "child_process";
import * as vscode from "vscode";
import { loadMcpConfig, McpServerConfig } from "./mcpConfig";

/**
 * MCP Client — implements the Model Context Protocol client.
 */

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema?: {
    type: string;
    properties?: Record<string, { type: string; description?: string }>;
    required?: string[];
  };
}

export interface McpToolCallResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

interface PendingRequest {
  resolve: (value: JsonRpcResponse) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class McpServerConnection {
  private process: child_process.ChildProcess | null = null;
  private requestId = 0;
  private pending = new Map<number, PendingRequest>();
  private buffer = "";
  private tools: McpTool[] = [];
  private initialized = false;
  private workspaceRoot: string = "";

  constructor(
    public readonly name: string,
    private readonly config: McpServerConfig
  ) {}

  async start(workspaceRoot?: string): Promise<void> {
    if (this.process) return;
    if (workspaceRoot) this.workspaceRoot = workspaceRoot;

    const env = { ...process.env, ...(this.config.env || {}) };
    const args = this.config.args || [];

    this.process = child_process.spawn(this.config.command, args, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: true
    });

    this.process.stdout?.on("data", (data: Buffer) => {
      this.handleData(data.toString());
    });

    this.process.stderr?.on("data", (data: Buffer) => {
      const msg = data.toString().trim();
      if (msg) console.log(`[MCP ${this.name} stderr]: ${msg}`);
    });

    this.process.on("exit", (code) => {
      console.log(`[MCP ${this.name}] exited with code ${code}`);
      this.cleanup();
      // PHASE 5: Auto-restart with backoff if it crashed unexpectedly
      if (code !== 0 && code !== null && this.workspaceRoot) {
        this.scheduleRestart(this.workspaceRoot);
      }
    });

    this.process.on("error", (err) => {
      console.error(`[MCP ${this.name}] spawn error:`, err.message);
      this.cleanup();
      if (this.workspaceRoot) {
        this.scheduleRestart(this.workspaceRoot);
      }
    });

    await this.initialize();
  }

  private restartAttempts = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;

  private scheduleRestart(workspaceRoot: string): void {
    // PHASE 5: Exponential backoff: 5s, 10s, 20s, 40s, max 60s
    const delay = Math.min(5000 * Math.pow(2, this.restartAttempts), 60000);
    this.restartAttempts++;
    console.log(`[MCP ${this.name}] scheduling restart in ${delay}ms (attempt ${this.restartAttempts})`);
    this.restartTimer = setTimeout(async () => {
      this.restartTimer = null;
      try {
        await this.start(workspaceRoot);
        if (this.initialized) {
          this.restartAttempts = 0;
          console.log(`[MCP ${this.name}] restarted successfully`);
        }
      } catch (err) {
        console.error(`[MCP ${this.name}] restart failed:`, err);
      }
    }, delay);
  }

  private async initialize(): Promise<void> {
    try {
      const response = await this.sendRequest("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "explicit-ai-assistant", version: "2.0.0" }
      });

      if (response.result) {
        this.initialized = true;
        this.sendNotification("notifications/initialized", {});
        await this.discoverTools();
      }
    } catch (err) {
      console.error(`[MCP ${this.name}] init failed:`, err);
    }
  }

  private async discoverTools(): Promise<void> {
    try {
      const response = await this.sendRequest("tools/list", {});
      const result = response.result as { tools?: McpTool[] } | undefined;
      this.tools = result?.tools ?? [];
    } catch {
      this.tools = [];
    }
  }

  getTools(): McpTool[] {
    return [...this.tools];
  }

  isReady(): boolean {
    return this.initialized && this.process !== null;
  }

  async callTool(toolName: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    if (!this.isReady()) {
      throw new Error(`MCP server "${this.name}" is not connected.`);
    }

    const response = await this.sendRequest("tools/call", {
      name: toolName,
      arguments: args
    });

    if (response.error) {
      throw new Error(`MCP tool error: ${response.error.message}`);
    }

    return response.result as McpToolCallResult;
  }

  private sendRequest(method: string, params: unknown): Promise<JsonRpcResponse> {
    return new Promise((resolve, reject) => {
      if (!this.process?.stdin?.writable) {
        reject(new Error("MCP server not running"));
        return;
      }

      const id = ++this.requestId;
      const request: JsonRpcRequest = { jsonrpc: "2.0", id, method, params };
      const message = JSON.stringify(request);
      const frame = `Content-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`;

      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timeout: ${method}`));
      }, 30000);

      this.pending.set(id, { resolve, reject, timer });
      this.process.stdin.write(frame);
    });
  }

  private sendNotification(method: string, params: unknown): void {
    if (!this.process?.stdin?.writable) return;
    const message = JSON.stringify({ jsonrpc: "2.0", method, params });
    const frame = `Content-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`;
    this.process.stdin.write(frame);
  }

  private handleData(data: string): void {
    this.buffer += data;

    while (true) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) break;

      const header = this.buffer.substring(0, headerEnd);
      const lengthMatch = header.match(/Content-Length:\s*(\d+)/i);
      if (!lengthMatch) {
        const jsonStart = this.buffer.indexOf("{");
        if (jsonStart >= 0) {
          try {
            const parsed = JSON.parse(this.buffer.substring(jsonStart));
            this.handleMessage(parsed);
            this.buffer = "";
            break;
          } catch { /* incomplete JSON */ }
        }
        break;
      }

      const contentLength = parseInt(lengthMatch[1], 10);
      const bodyStart = headerEnd + 4;
      if (this.buffer.length < bodyStart + contentLength) break;

      const body = this.buffer.substring(bodyStart, bodyStart + contentLength);
      this.buffer = this.buffer.substring(bodyStart + contentLength);

      try {
        const message = JSON.parse(body);
        this.handleMessage(message);
      } catch {
        // Malformed JSON, skip
      }
    }
  }

  private handleMessage(message: JsonRpcResponse): void {
    if (message.id !== undefined && this.pending.has(message.id)) {
      const pending = this.pending.get(message.id)!;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      pending.resolve(message);
    }
  }

  stop(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.process) {
      this.process.kill();
      this.cleanup();
    }
  }

  private cleanup(): void {
    this.process = null;
    this.initialized = false;
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error("MCP server disconnected"));
    }
    this.pending.clear();
  }
}

/**
 * MCP Manager — manages all MCP server connections.
 */
export class McpManager {
  private connections = new Map<string, McpServerConnection>();

  async loadAndConnect(workspaceRoot: string): Promise<void> {
    const config = await loadMcpConfig(workspaceRoot);

    for (const [name, serverConfig] of Object.entries(config.mcpServers)) {
      if (serverConfig.disabled) continue;
      if (this.connections.has(name)) continue;

      const connection = new McpServerConnection(name, serverConfig);
      this.connections.set(name, connection);

      try {
        await connection.start(workspaceRoot);
      } catch (err) {
        console.error(`[MCP] Failed to start server "${name}":`, err);
        this.connections.delete(name);
      }
    }
  }

  getAllTools(): Array<McpTool & { serverName: string }> {
    const tools: Array<McpTool & { serverName: string }> = [];
    for (const [name, conn] of this.connections) {
      if (!conn.isReady()) continue;
      for (const tool of conn.getTools()) {
        // PHASE 5: Include full parameter schema in the tool description
        tools.push({ ...tool, serverName: name });
      }
    }
    return tools;
  }

  async callTool(serverName: string, toolName: string, args: Record<string, unknown>): Promise<string> {
    const conn = this.connections.get(serverName);
    if (!conn || !conn.isReady()) {
      throw new Error(`MCP server "${serverName}" is not connected.`);
    }

    const result = await conn.callTool(toolName, args);

    const texts = result.content
      .filter((c) => c.type === "text" && c.text)
      .map((c) => c.text!);

    if (result.isError) {
      throw new Error(texts.join("\n") || "MCP tool returned an error");
    }

    return texts.join("\n") || "(no output)";
  }

  findToolServer(toolName: string): string | undefined {
    for (const [name, conn] of this.connections) {
      if (!conn.isReady()) continue;
      if (conn.getTools().some((t) => t.name === toolName)) {
        return name;
      }
    }
    return undefined;
  }

  getConnectedServers(): Array<{ name: string; tools: McpTool[]; ready: boolean }> {
    const servers: Array<{ name: string; tools: McpTool[]; ready: boolean }> = [];
    for (const [name, conn] of this.connections) {
      servers.push({ name, tools: conn.getTools(), ready: conn.isReady() });
    }
    return servers;
  }

  async reconnect(serverName: string, workspaceRoot: string): Promise<void> {
    const existing = this.connections.get(serverName);
    if (existing) {
      existing.stop();
      this.connections.delete(serverName);
    }

    const config = await loadMcpConfig(workspaceRoot);
    const serverConfig = config.mcpServers[serverName];
    if (!serverConfig || serverConfig.disabled) return;

    const connection = new McpServerConnection(serverName, serverConfig);
    this.connections.set(serverName, connection);
    await connection.start(workspaceRoot);
  }

  stopAll(): void {
    for (const [, conn] of this.connections) {
      conn.stop();
    }
    this.connections.clear();
  }
}

export const mcpManager = new McpManager();
