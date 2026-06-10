import * as fs from "fs/promises";
import * as path from "path";
import * as vscode from "vscode";

export interface Skill {
  id: string;
  name: string;
  description: string;
  instructions: string;
}

const SKILLS_DIR = ".explicitai/skills";

let cachedSkills: Skill[] | null = null;

function getWorkspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

export async function listSkills(): Promise<Skill[]> {
  if (cachedSkills) return cachedSkills;

  const root = getWorkspaceRoot();
  if (!root) return [];

  const skills: Skill[] = [];
  const skillsPath = path.join(root, SKILLS_DIR);

  try {
    const entries = await fs.readdir(skillsPath);
    for (const entry of entries) {
      if (!entry.endsWith(".md")) continue;
      try {
        const content = await fs.readFile(path.join(skillsPath, entry), "utf8");
        const id = entry.replace(/\.md$/, "");
        const name = extractTitle(content) || id;
        const description = extractDescription(content) || `${name} skill`;
        skills.push({ id, name, description, instructions: content });
      } catch { /* skip unreadable */ }
    }
  } catch {
    // Skills directory doesn't exist — try loading bundled skills
    const builtinSkills = await loadBuiltinSkills();
    skills.push(...builtinSkills);
  }

  // Sort by name
  skills.sort((a, b) => a.name.localeCompare(b.name));
  cachedSkills = skills;
  return skills;
}

export async function getSkill(id: string): Promise<Skill | undefined> {
  const skills = await listSkills();
  return skills.find((s) => s.id === id);
}

export async function loadSkillInstructions(skillIds: string[]): Promise<string> {
  const parts: string[] = [];
  for (const id of skillIds) {
    const skill = await getSkill(id);
    if (skill) {
      parts.push(`═══ SKILL: ${skill.name} ═══\n${skill.instructions}`);
    }
  }
  return parts.join("\n\n");
}

function extractTitle(content: string): string {
  const match = content.match(/^#\s+(.+)/m);
  return match ? match[1].trim() : "";
}

function extractDescription(content: string): string {
  // Try first non-heading line after the title
  const lines = content.split("\n");
  let foundTitle = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("# ") && !foundTitle) {
      foundTitle = true;
      continue;
    }
    if (foundTitle && trimmed && !trimmed.startsWith("#")) {
      return trimmed.replace(/^>\s*/, "").slice(0, 120);
    }
  }
  return "";
}

async function loadBuiltinSkills(): Promise<Skill[]> {
  const root = getWorkspaceRoot();
  if (!root) return [];

  // Check extension's bundled skills directory
  try {
    const ext = vscode.extensions.getExtension("kelvin-danga.explicit-ai-assistant");
    if (ext) {
      const skillDir = path.join(ext.extensionPath, "skills");
      const entries = await fs.readdir(skillDir);
      const skills: Skill[] = [];
      for (const entry of entries) {
        if (!entry.endsWith(".md")) continue;
        const content = await fs.readFile(path.join(skillDir, entry), "utf8");
        const id = entry.replace(/\.md$/, "");
        const name = extractTitle(content) || id;
        const description = extractDescription(content) || `${name} skill`;
        skills.push({ id, name, description, instructions: content });
      }
      return skills;
    }
  } catch { /* no bundled skills */ }
  return [];
}

export function invalidateSkillsCache(): void {
  cachedSkills = null;
}

export function getSkillsDir(): string {
  const root = getWorkspaceRoot();
  if (!root) return "";
  return path.join(root, SKILLS_DIR);
}
