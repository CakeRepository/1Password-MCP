/**
 * The contract every 1Password backend provides to tools and resources.
 *
 * It is the slice of the service account SDK client (`@1password/sdk`) this
 * server uses, so that SDK's client satisfies it as is. Other backends (see
 * `connect-client.ts`) normalize their data to the same shapes, which keeps the
 * vault allow-list and concealment rules in one place: the shared callers.
 */

import type { Client } from "@1password/sdk";

export interface OnePasswordBackend {
  vaults: Pick<Client["vaults"], "list">;
  items: Pick<
    Client["items"],
    "list" | "get" | "create" | "put" | "delete" | "archive"
  >;
  secrets: Pick<Client["secrets"], "resolveAll">;
}
