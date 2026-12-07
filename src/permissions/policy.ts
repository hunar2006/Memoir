import type {
  ClientPermission,
  PermissionsPolicy,
  ReadScope,
} from "./types.js";

export function resolveClientPermission(
  policy: PermissionsPolicy,
  client: string,
): ClientPermission {
  return policy.clients.get(client) ?? policy.defaults;
}

export function canWriteProject(
  permission: ClientPermission,
  project: string,
): boolean {
  const wildcard = permission.writeWildcard ?? permission.wildcard;
  const projects = permission.writeProjects ?? permission.projects;
  return permission.write && (wildcard || projects.has(project));
}

export function canReadProject(
  permission: ClientPermission,
  project: string,
): boolean {
  return (
    permission.read && (permission.wildcard || permission.projects.has(project))
  );
}

export function resolveReadScope(permission: ClientPermission): ReadScope {
  if (!permission.read) {
    return { kind: "none" };
  }
  if (permission.wildcard) {
    return { kind: "all" };
  }
  if (permission.projects.size === 0) {
    return { kind: "none" };
  }
  return { kind: "projects", projects: [...permission.projects].sort() };
}
