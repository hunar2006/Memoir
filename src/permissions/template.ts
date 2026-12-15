import { Document, Scalar, YAMLMap, YAMLSeq, isMap, parseDocument } from "yaml";
import { WRITER_PATTERN, normalizeLineEndings } from "../store/index.js";
import { PERMISSIONS_VERSION, RESERVED_CLIENT_IDS } from "./types.js";

export const PERMISSIONS_TEMPLATE_COMMENT =
  "# Memoir permissions. Edit by hand to narrow access (SPEC 6).";

export type ClientIdValidationResult =
  | { readonly ok: true; readonly clientId: string }
  | { readonly ok: false; readonly reason: string };

export type ClientIdListValidationResult =
  | { readonly ok: true; readonly clientIds: readonly string[] }
  | { readonly ok: false; readonly reason: string };

function createFlowSeq(items: readonly Scalar[]): YAMLSeq {
  const seq = new YAMLSeq();
  seq.flow = true;
  for (const item of items) {
    seq.add(item);
  }
  return seq;
}

function projectScalar(value: string): Scalar {
  const scalar = new Scalar(value);
  if (value === "*") scalar.type = Scalar.QUOTE_DOUBLE;
  return scalar;
}

function createPermissionEntryNode(
  read: boolean,
  write: boolean,
  wildcard: boolean,
  projects: readonly string[] = [],
  writeProjects?: readonly string[],
): YAMLMap {
  const entry = new YAMLMap();
  entry.set("read", read);
  entry.set("write", write);
  entry.set(
    "projects",
    createFlowSeq(
      wildcard ? [projectScalar("*")] : projects.map(projectScalar),
    ),
  );
  if (writeProjects !== undefined) {
    entry.set(
      "write_projects",
      createFlowSeq(writeProjects.map(projectScalar)),
    );
  }
  return entry;
}

export interface PermissionsTemplateAccess {
  readonly fullAccess?: boolean;
  readonly project?: string;
}

/** Validate one `--client` id against SPEC 5 item 2 and reserved ids. */
export function validateClientId(clientId: string): ClientIdValidationResult {
  if (typeof clientId !== "string" || clientId.length === 0) {
    return { ok: false, reason: "Client id cannot be empty." };
  }
  if (!WRITER_PATTERN.test(clientId)) {
    return {
      ok: false,
      reason: `Invalid client id ${JSON.stringify(clientId)}: must match ^[a-z0-9][a-z0-9-]{0,39}$.`,
    };
  }
  if (RESERVED_CLIENT_IDS.has(clientId)) {
    return {
      ok: false,
      reason: `Reserved client id ${JSON.stringify(clientId)} cannot be used.`,
    };
  }
  return { ok: true, clientId };
}

/** Validate all client ids in order and deduplicate silently while keeping order. */
export function validateAndDeduplicateClientIds(
  clientIds: readonly string[],
): ClientIdListValidationResult {
  const seen = new Set<string>();
  const unique: string[] = [];

  for (const rawId of clientIds) {
    const checked = validateClientId(rawId);
    if (!checked.ok) {
      return checked;
    }
    if (!seen.has(checked.clientId)) {
      seen.add(checked.clientId);
      unique.push(checked.clientId);
    }
  }

  return { ok: true, clientIds: unique };
}

/** Serialize a version 1 `permissions.yaml` with deny-all defaults and the requested client access. */
export function serializePermissionsTemplate(
  clientIds: readonly string[],
  access: PermissionsTemplateAccess = { fullAccess: true },
): string {
  const validated = validateAndDeduplicateClientIds(clientIds);
  if (!validated.ok) {
    throw new Error(validated.reason);
  }

  const doc = new Document({});
  doc.commentBefore = PERMISSIONS_TEMPLATE_COMMENT.slice(1);
  doc.set("version", PERMISSIONS_VERSION);
  doc.set("defaults", createPermissionEntryNode(false, false, false));

  const clientsMap = new YAMLMap();
  for (const clientId of validated.clientIds) {
    if (access.fullAccess !== false) {
      clientsMap.set(clientId, createPermissionEntryNode(true, true, true));
    } else if (access.project !== undefined) {
      clientsMap.set(
        clientId,
        createPermissionEntryNode(
          true,
          true,
          false,
          [access.project, "global"],
          [access.project],
        ),
      );
    } else {
      clientsMap.set(
        clientId,
        createPermissionEntryNode(true, false, false, ["global"]),
      );
    }
  }
  doc.set("clients", clientsMap);

  const rendered = normalizeLineEndings(
    doc.toString({ lineWidth: 0, flowCollectionPadding: false }),
  );
  return rendered.endsWith("\n") ? rendered : `${rendered}\n`;
}

/**
 * Adds one client with full access to an existing permissions.yaml, keeping the
 * rest of the file (comments included). Returns null when the file has no
 * `clients` map to add to, so a hand edited file is never rewritten blindly.
 */
export function addClientWithFullAccess(
  raw: string,
  clientId: string,
): string | null {
  const checked = validateClientId(clientId);
  if (!checked.ok) throw new Error(checked.reason);
  const doc = parseDocument(raw);
  if (doc.errors.length > 0) return null;
  const clients = doc.get("clients");
  if (!isMap(clients)) return null;
  if (clients.has(clientId)) return normalizeLineEndings(raw);
  clients.set(clientId, createPermissionEntryNode(true, true, true));
  const rendered = normalizeLineEndings(
    doc.toString({ lineWidth: 0, flowCollectionPadding: false }),
  );
  return rendered.endsWith("\n") ? rendered : `${rendered}\n`;
}
