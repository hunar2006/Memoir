import fs from "node:fs/promises";
import path from "node:path";

export interface SyntheticClientRule {
  read: boolean;
  write: boolean;
  projects: readonly string[];
}

export interface SyntheticPermissionsConfig {
  defaults?: SyntheticClientRule;
  clients?: Readonly<Record<string, SyntheticClientRule>>;
}

function formatProjects(projects: readonly string[]): string {
  if (projects.length === 0) return "[]";
  return `[${projects.map((project) => JSON.stringify(project)).join(", ")}]`;
}

export function renderSyntheticPermissions(
  config: SyntheticPermissionsConfig,
): string {
  const defaults = config.defaults ?? {
    read: false,
    write: false,
    projects: [],
  };
  const clients = config.clients ?? {};
  const lines = [
    "version: 1",
    "defaults:",
    `  read: ${defaults.read}`,
    `  write: ${defaults.write}`,
    `  projects: ${formatProjects(defaults.projects)}`,
  ];
  const entries = Object.entries(clients);
  if (entries.length === 0) {
    lines.push("clients: {}");
  } else {
    lines.push("clients:");
    for (const [id, rule] of entries) {
      lines.push(`  ${id}:`);
      lines.push(`    read: ${rule.read}`);
      lines.push(`    write: ${rule.write}`);
      lines.push(`    projects: ${formatProjects(rule.projects)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export async function writeSyntheticPermissions(
  storePath: string,
  config: SyntheticPermissionsConfig,
): Promise<string> {
  const filePath = path.join(storePath, "permissions.yaml");
  await fs.writeFile(filePath, renderSyntheticPermissions(config), "utf8");
  return filePath;
}

export async function writeFullAccessPermissions(
  storePath: string,
  clientIds: readonly string[],
): Promise<string> {
  const clients: Record<string, SyntheticClientRule> = {};
  for (const id of clientIds) {
    clients[id] = { read: true, write: true, projects: ["*"] };
  }
  return writeSyntheticPermissions(storePath, { clients });
}
