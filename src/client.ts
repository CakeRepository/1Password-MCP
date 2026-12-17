/**
 * 1Password client singleton, for the backend selected by `OP_MCP_BACKEND`.
 */

import { createClient } from "@1password/sdk";
import type { OnePasswordBackend } from "./backend.js";
import { getConfig, getConnectSettings } from "./config.js";
import { log } from "./logger.js";

let clientPromise: Promise<OnePasswordBackend> | undefined;

/** Ensure a service account token is available; throw otherwise. */
export function requireServiceAccountToken(): string {
  const config = getConfig();
  if (!config.serviceAccountToken) {
    log("error", "Missing service account token.");
    throw new Error(
      "Service account token is required. Provide it via --service-account-token, OP_SERVICE_ACCOUNT_TOKEN, or macOS Keychain with OP_KEYCHAIN_SERVICE.",
    );
  }
  return config.serviceAccountToken;
}

/** Load the Connect SDK only when it is used; service accounts never need it. */
async function createConnectClient(
  settings: { host: string; token: string },
): Promise<OnePasswordBackend> {
  const { createConnectBackend } = await import("./connect-client.js");
  return createConnectBackend(settings);
}

/**
 * Get (or lazily create) the 1Password client. The backend is only ever the
 * configured one: a misconfigured Connect backend is an error, never a fallback
 * to the service account.
 */
export async function getClient(): Promise<OnePasswordBackend> {
  if (!clientPromise) {
    const config = getConfig();
    log("debug", "Initializing 1Password client.", { backend: config.backend });
    if (config.backend !== "service-account") {
      clientPromise = createConnectClient(getConnectSettings(config));
      return clientPromise;
    }
    const token = requireServiceAccountToken();
    clientPromise = createClient({
      auth: token,
      integrationName: config.integrationName,
      integrationVersion: config.integrationVersion,
    });
  }
  return clientPromise;
}

/** Reset the client singleton (useful for testing). */
export function resetClient(): void {
  clientPromise = undefined;
}
