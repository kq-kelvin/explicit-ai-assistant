import { ChatMessage, getContentText } from "./llmClient";
import { estimateMessagesTokens, getContextLimit } from "./tokenBudget";

/**
 * PHASE 4: Conversation compactor with smarter context management.
 * Instead of dropping old messages, this:
 * 1. Extracts key decisions, code snippets, and file paths from older messages
 * 2. Preserves important context (file paths, tool results, decisions)
 * 3. Summarizes chatty/verbose messages more aggressively
 */

const MAX_KEEP_RECENT = 6;

/**
 * Check if the conversation needs compacting.
 */
export function needsCompacting(messages: ChatMessage[]): boolean {
  const tokens = estimateMessagesTokens(messages);
  const limit = getContextLimit();
  return tokens > limit * 0.8;
}

/**
 * Compact a conversation by replacing older messages with a structured summary.
 * Smarter than the previous version:
 * - Extracts file paths, tool results, and decisions from older messages
 * - Keeps more recent messages (6 instead of 4)
 * - Preserves code snippets that were discussed
 */
export function compactConversation(messages: ChatMessage[]): {
  compacted: ChatMessage[];
  summary: string;
  droppedCount: number;
} {
  if (messages.length <= 4) {
    return { compacted: messages, summary: "", droppedCount: 0 };
  }

  const limit = getContextLimit();
  const system = messages[0]?.role === "system" ? messages[0] : null;
  const rest = system ? messages.slice(1) : [...messages];

  // Keep more recent messages (6 = ~3 exchanges)
  const keepCount = Math.min(MAX_KEEP_RECENT, rest.length);
  const recent = rest.slice(-keepCount);
  const older = rest.slice(0, -keepCount);

  if (older.length === 0) {
    return { compacted: messages, summary: "", droppedCount: 0 };
  }

  // Generate a smarter summary from the older messages
  const summary = generateSmartSummary(older);

  const summaryMessage: ChatMessage = {
    role: "user",
    content: `[Conversation summary — ${older.length} earlier messages compacted]\n\n${summary}\n\n[End of summary — recent messages follow]`
  };

  const compacted = system
    ? [system, summaryMessage, ...recent]
    : [summaryMessage, ...recent];

  // Verify we're under budget
  const newTokens = estimateMessagesTokens(compacted);
  if (newTokens > limit) {
    // Still too big — aggressively trim
    const minimal = system
      ? [system, summaryMessage, recent[recent.length - 1]]
      : [summaryMessage, recent[recent.length - 1]];
    return { compacted: minimal, summary, droppedCount: older.length + keepCount - 1 };
  }

  return { compacted, summary, droppedCount: older.length };
}

/**
 * Generate a smarter summary from messages.
 * Extracts:
 * - File paths mentioned
 * - Key decisions / conclusions
 * - Tool operations performed
 * - Code patterns discussed
 */
function generateSmartSummary(messages: ChatMessage[]): string {
  const sections: string[] = [];

  // Extract files mentioned
  const filePaths = new Set<string>();
  const filePattern = /[`'"]?([^\s`'"]+\.[a-z]+(?:ts|js|tsx|jsx|cs|py|go|rs|json|yml|yaml|md|css|html))[`'"]?/gi;
  for (const msg of messages) {
    const text = getContentText(msg.content);
    let match: RegExpExecArray | null;
    while ((match = filePattern.exec(text)) !== null) {
      const p = match[1].trim();
      if (p.includes("/") || p.includes("\\") || p.match(/\.\w{2,4}$/)) {
        filePaths.add(p.replace(/^[`'"]/, "").replace(/[`'"]$/, ""));
      }
    }
  }
  if (filePaths.size > 0) {
    sections.push("Files discussed: " + [...filePaths].slice(0, 15).join(", "));
  }

  // Extract tool operations
  const toolOps: string[] = [];
  const toolPattern = /\[Tool result: (\w+)\]/g;
  let tMatch: RegExpExecArray | null;
  while ((tMatch = toolPattern.exec(messages.map((m) => getContentText(m.content)).join("\n"))) !== null) {
    if (!toolOps.includes(tMatch[1])) toolOps.push(tMatch[1]);
  }
  if (toolOps.length > 0) {
    sections.push("Tools used: " + toolOps.join(", "));
  }

  // Extract key decisions and conclusions from assistant messages
  const assistantMessages = messages.filter((m) => m.role === "assistant");
  if (assistantMessages.length > 0) {
    // Get first substantive sentence from each assistant message
    const conclusions: string[] = [];
    for (const msg of assistantMessages) {
      // Skip purely tool-call responses
      const clean = getContentText(msg.content)
        .replace(/```[\s\S]*?```/g, "")
        .replace(/\[Tool result:.*?\]/g, "")
        .trim();
      if (clean.length > 20) {
        const firstLine = clean.split("\n")[0].trim();
        const firstSentence = firstLine.split(/[.!?]/)[0]?.trim();
        if (firstSentence && firstSentence.length > 15) {
          conclusions.push(firstSentence + ".");
        }
      }
    }
    if (conclusions.length > 0) {
      sections.push("Decisions/Conclusions: " + conclusions.slice(-3).join(" "));
    }
  }

  // Extract user topics
  const userMessages = messages.filter((m) => m.role === "user");
  if (userMessages.length > 0) {
    const topics = userMessages.map((m) => {
      const text = getContentText(m.content);
      const firstLine = text.split("\n")[0].trim();
      return firstLine.length > 120 ? firstLine.substring(0, 120) + "..." : firstLine;
    });
    sections.push("User topics: " + topics.join("; "));
  }

  sections.push(`(${userMessages.length} user messages, ${assistantMessages.length} AI responses compacted)`);

  return sections.join("\n\n");
}

/**
 * Get the compaction prompt for LLM-based summarization.
 */
export function getCompactPrompt(): string {
  return `Summarize the conversation so far in a concise paragraph. Include:
- Key decisions made
- Files and code discussed
- Important context established
- Current task/goal being worked on
Keep it under 200 words.`;
}
