/**
 * Shared helpers for parsing and validating `op://vault/item/field` secret
 * references, used by `op_run`, `op_check_ref`, `item_get`, and `password_read`.
 *
 * `assertVaultAllowed` is only a textual pre-check on the vault segment as
 * written in a reference. The vault a reference actually resolves to is checked
 * by ID with the helpers in `vault-access.ts`.
 */

import type { Item, ItemField } from "@1password/sdk";
import { getConfig } from "./config.js";

export interface ParsedSecretRef {
  /** Raw reference string, e.g. "op://Private/github/token". */
  raw: string;
  /** Vault segment (name or ID) as written in the reference. */
  vault: string;
  /** Item segment (name or ID) as written in the reference. */
  item: string;
  /** Field segment as written: `[section/]field[?query]` (see `parseFieldPath`). */
  field: string;
}

const OP_REF_PATTERN = /^op:\/\/([^/]+)\/([^/]+)\/(.+)$/;

/** True if the given string looks like an `op://` secret reference. */
export function isSecretRef(value: string): boolean {
  return OP_REF_PATTERN.test(value);
}

/** Parse an `op://vault/item/field` reference into its segments. */
export function parseSecretRef(raw: string): ParsedSecretRef {
  const match = OP_REF_PATTERN.exec(raw);
  if (!match) {
    throw new Error(
      `Invalid secret reference '${raw}'. Expected format: op://vault/item/field`,
    );
  }
  const [, vault, item, field] = match;
  return { raw, vault, item, field };
}

/** The field segment of a reference, split into its parts. */
export interface FieldPath {
  /** Section name or ID, when the reference is section-qualified. */
  section?: string;
  /** Field name or ID. */
  field: string;
  /** Query string without the `?`, e.g. "attribute=otp". */
  query?: string;
}

/** Split `[section/]field[?query]`; undefined if it has any other shape. */
export function parseFieldPath(fieldSegment: string): FieldPath | undefined {
  const queryStart = fieldSegment.indexOf("?");
  const path = queryStart < 0 ? fieldSegment : fieldSegment.slice(0, queryStart);
  const query = queryStart < 0 ? undefined : fieldSegment.slice(queryStart + 1);
  const parts = path.split("/");
  if (parts.length > 2 || parts.some((part) => part === "")) return undefined;
  return parts.length === 2
    ? { section: parts[0], field: parts[1], query }
    : { field: parts[0], query };
}

/**
 * Find the fields of an item that a field path names, case-insensitively. A
 * match on the field ID wins over matches on the title, so a built-in field
 * such as `password` is not ambiguous with a custom field of the same title.
 */
export function findReferencedFields(
  item: Pick<Item, "fields" | "sections">,
  path: FieldPath,
): { sectionFound: boolean; fields: ItemField[] } {
  let candidates = item.fields ?? [];
  if (path.section !== undefined) {
    const section = path.section.toLowerCase();
    const sectionIds = new Set(
      (item.sections ?? [])
        .filter(({ id, title }) => [id, title].some((s) => s?.toLowerCase() === section))
        .map(({ id }) => id),
    );
    if (sectionIds.size === 0) return { sectionFound: false, fields: [] };
    candidates = candidates.filter(
      ({ sectionId }) => sectionId !== undefined && sectionIds.has(sectionId),
    );
  }

  const wanted = path.field.toLowerCase();
  const byId = candidates.filter(({ id }) => id?.toLowerCase() === wanted);
  return {
    sectionFound: true,
    fields: byId.length > 0
      ? byId
      : candidates.filter(({ title }) => title?.toLowerCase() === wanted),
  };
}

/**
 * Throw if the reference's vault segment is not in the server's configured
 * vault allow-list. An empty allow-list (the default) permits any vault.
 * Comparison is case-insensitive against vault names/IDs.
 */
export function assertVaultAllowed(vault: string): void {
  const { allowedVaults } = getConfig();
  if (allowedVaults.length === 0) return; // no restriction configured
  const normalized = vault.toLowerCase();
  const allowed = allowedVaults.some((entry) => entry.toLowerCase() === normalized);
  if (!allowed) {
    throw new Error(
      `Vault '${vault}' is not in the allowed vault list (${allowedVaults.join(", ")}). ` +
        "Configure OP_MCP_ALLOWED_VAULTS or --allowed-vaults to permit it.",
    );
  }
}
