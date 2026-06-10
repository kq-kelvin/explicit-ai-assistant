import * as vscode from "vscode";
import * as fs from "fs/promises";
import * as path from "path";
import { getConfig } from "./config";

interface IndexChunk {
  filePath: string;
  relativePath: string;
  startLine: number;
  content: string;
  embedding: number[];
}

let index: IndexChunk[] | null = null;
let indexBuildPromise: Promise<void> | null = null;

const INDEXABLE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".cs", ".java", ".py", ".go", ".rs", ".vue", ".svelte",
  ".html", ".css", ".scss", ".less",
  ".json", ".yaml", ".yml", ".md", ".sql", ".sh"
]);

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0, magA = 0, magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : dot / denom;
}

function chunkContent(content: string, filePath: string, relativePath: string): IndexChunk[] {
  const lines = content.split("\n");
  const chunks: IndexChunk[] = [];
  const CHUNK_SIZE = 100;
  const OVERLAP = 20;

  for (let i = 0; i < lines.length; i += CHUNK_SIZE - OVERLAP) {
    const chunkLines = lines.slice(i, i + CHUNK_SIZE);
    const chunkText = chunkLines.join("\n");
    if (chunkText.trim().length < 10) continue;
    chunks.push({
      filePath,
      relativePath,
      startLine: i + 1,
      content: chunkText,
      embedding: []
    });
  }
  return chunks;
}

async function getEmbedding(text: string): Promise<number[]> {
  const cfg = getConfig();
  const baseUrl = cfg.lmStudioBaseUrl.replace(/\/$/, "");
  const url = `${baseUrl}/v1/embeddings`;

  const body = {
    model: cfg.defaultModel,
    input: text
  };

  const headers: Record<string, string> = {
    "Content-Type": "application/json"
  };
  if (cfg.apiKey) headers["Authorization"] = `Bearer ${cfg.apiKey}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);

  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });

    if (!res.ok) {
      const errBody = await res.text();
      throw new Error(`Embeddings API error (${res.status}): ${errBody}`);
    }

    const data = (await res.json()) as {
      data?: Array<{ embedding: number[] }>;
      error?: { message?: string };
    };

    if (data.error?.message) throw new Error(data.error.message);
    return data.data?.[0]?.embedding ?? [];
  } catch (err) {
    if (controller.signal.aborted) throw new Error("Embeddings request timed out");
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

export async function buildCodebaseIndex(): Promise<void> {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return;

  const uris = await vscode.workspace.findFiles(
    "**/*.{ts,tsx,js,jsx,mjs,cjs,cs,java,py,go,rs,vue,svelte,html,css,scss,less,json,yaml,yml,md,sql,sh}",
    "**/{node_modules,.git,dist,build,.next,coverage,__pycache__,.cache,target,venv,out}/**",
    2000
  );

  if (uris.length === 0) return;

  const allChunks: IndexChunk[] = [];

  for (const uri of uris) {
    try {
      const content = await fs.readFile(uri.fsPath, "utf8");
      const relative = vscode.workspace.asRelativePath(uri);
      const chunks = chunkContent(content, uri.fsPath, relative);
      allChunks.push(...chunks);
    } catch { /* skip unreadable */ }
  }

  if (allChunks.length === 0) return;

  // Limit to 500 chunks to avoid excessive API calls
  const targetChunks = allChunks.slice(0, 500);

  // Generate embeddings in batches
  const BATCH_SIZE = 10;
  for (let i = 0; i < targetChunks.length; i += BATCH_SIZE) {
    const batch = targetChunks.slice(i, i + BATCH_SIZE);
    try {
      const texts = batch.map((c) => c.content);
      const results = await embedBatch(texts);
      for (let j = 0; j < batch.length; j++) {
        if (results[j]) batch[j].embedding = results[j];
      }
    } catch { /* skip failed batch */ }
  }

  index = targetChunks.filter((c) => c.embedding.length > 0);
}

async function embedBatch(texts: string[]): Promise<number[][]> {
  const cfg = getConfig();
  const baseUrl = cfg.lmStudioBaseUrl.replace(/\/$/, "");
  const url = `${baseUrl}/v1/embeddings`;

  const body = {
    model: cfg.defaultModel,
    input: texts
  };

  const headers: Record<string, string> = {
    "Content-Type": "application/json"
  };
  if (cfg.apiKey) headers["Authorization"] = `Bearer ${cfg.apiKey}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000);

  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });

    if (!res.ok) {
      const errBody = await res.text();
      throw new Error(`Embeddings API error (${res.status}): ${errBody}`);
    }

    const data = (await res.json()) as {
      data?: Array<{ embedding: number[] }>;
    };

    if (!data.data) return [];
    return data.data.map((d) => d.embedding);
  } finally {
    clearTimeout(timeout);
  }
}

export function invalidateCodebaseIndex(): void {
  index = null;
}

export async function searchCodebase(query: string, maxResults = 8): Promise<Array<{ relativePath: string; content: string; startLine: number; score: number }>> {
  const startTime = Date.now();

  // Build index if needed
  if (!index) {
    indexBuildPromise = buildCodebaseIndex();
    await indexBuildPromise;
    indexBuildPromise = null;
  }
  if (!index || index.length === 0) return [];

  // Get query embedding
  let queryEmbedding: number[];
  try {
    queryEmbedding = await getEmbedding(query);
  } catch {
    return [];
  }
  if (queryEmbedding.length === 0) return [];

  // Score all chunks by cosine similarity
  const scored = index
    .map((chunk) => ({
      relativePath: chunk.relativePath,
      content: chunk.content,
      startLine: chunk.startLine,
      score: cosineSimilarity(queryEmbedding, chunk.embedding)
    }))
    .sort((a, b) => b.score - a.score);

  const elapsed = Date.now() - startTime;
  console.log(`[codebaseIndex] Searched ${index.length} chunks in ${elapsed}ms`);

  return scored.slice(0, maxResults);
}

export function getIndexStats(): { chunkCount: number; fileCount: number } {
  if (!index) return { chunkCount: 0, fileCount: 0 };
  const files = new Set(index.map((c) => c.relativePath));
  return { chunkCount: index.length, fileCount: files.size };
}
