import { Document, Scalar, YAMLMap, YAMLSeq } from "yaml";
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

function createPermissionEntryNode(
  read: boolean,
  write: boolean,
  wildcard: boolean,
): YAMLMap {
  const entry = new YAMLMap();
  entry.set("read", read);
  entry.set("write", write);
  if (wildcard) {
    const star = new Scalar("*");
    star.type = Scalar.QUOTE_DOUBLE;
    entry.set("projects", createFlowSeq([star]));
  } else {
    entry.set("projects", createFlowSeq([]));
  }
  return entry;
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

/** Serialize a version 1 `permissions.yaml` with deny-all defaults and full-access clients. */
export function serializePermissionsTemplate(
  clientIds: readonly string[],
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
    clientsMap.set(clientId, createPermissionEntryNode(true, true, true));
  }
  doc.set("clients", clientsMap);

  const rendered = normalizeLineEndings(
    doc.toString({ lineWidth: 0, flowCollectionPadding: false }),
  );
  return rendered.endsWith("\n") ? rendered : `${rendered}\n`;
}
