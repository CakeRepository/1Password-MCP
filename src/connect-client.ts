/**
 * Read-only 1Password Connect backend.
 *
 * Adapts the official `@1password/connect` SDK to `OnePasswordBackend`. Connect
 * has no endpoint that resolves `op://` references, so `resolveAll` does it here:
 * names and IDs are matched case-insensitively, an ID match wins over a name
 * match, and anything still ambiguous is rejected rather than guessed.
 */

import { OnePasswordConnect, type OPConnect } from "@1password/connect";
import {
  AutofillBehavior,
  ItemCategory,
  ItemFieldType,
  ItemState,
  type Item,
  type ItemField,
  type ItemOverview,
  type ResolveAllResponse,
  type ResolveReferenceError,
  type ResolvedReference,
  type VaultOverview,
  type Website,
} from "@1password/sdk";
import type { OnePasswordBackend } from "./backend.js";
import { findReferencedFields, parseFieldPath, parseSecretRef } from "./secret-ref.js";

type ConnectVault = Awaited<ReturnType<OPConnect["listVaults"]>>[number];
type ConnectItem = Awaited<ReturnType<OPConnect["listItems"]>>[number];
type ConnectFullItem = Awaited<ReturnType<OPConnect["getItemById"]>>;
type ConnectField = NonNullable<ConnectFullItem["fields"]>[number];

/** The Connect SDK calls the adapter makes; `OPConnect` satisfies it. */
export type ConnectApi = Pick<OPConnect, "listVaults" | "listItems" | "getItemById">;

/** Connect category -> service account SDK category. Others become Unsupported. */
const CATEGORIES: Readonly<Record<string, ItemCategory>> = {
  LOGIN: ItemCategory.Login,
  PASSWORD: ItemCategory.Password,
  SERVER: ItemCategory.Server,
  DATABASE: ItemCategory.Database,
  CREDIT_CARD: ItemCategory.CreditCard,
  MEMBERSHIP: ItemCategory.Membership,
  PASSPORT: ItemCategory.Passport,
  SOFTWARE_LICENSE: ItemCategory.SoftwareLicense,
  OUTDOOR_LICENSE: ItemCategory.OutdoorLicense,
  SECURE_NOTE: ItemCategory.SecureNote,
  WIRELESS_ROUTER: ItemCategory.Router,
  BANK_ACCOUNT: ItemCategory.BankAccount,
  DRIVER_LICENSE: ItemCategory.DriverLicense,
  IDENTITY: ItemCategory.Identity,
  REWARD_PROGRAM: ItemCategory.Rewards,
  DOCUMENT: ItemCategory.Document,
  EMAIL_ACCOUNT: ItemCategory.Email,
  SOCIAL_SECURITY_NUMBER: ItemCategory.SocialSecurityNumber,
  API_CREDENTIAL: ItemCategory.ApiCredentials,
  MEDICAL_RECORD: ItemCategory.MedicalRecord,
  SSH_KEY: ItemCategory.SshKey,
};

/**
 * Connect field type -> service account SDK field type. Any other type becomes
 * Unsupported, which `item_get` conceals, so an unknown type never leaks.
 */
const FIELD_TYPES: Readonly<Record<string, ItemFieldType>> = {
  STRING: ItemFieldType.Text,
  EMAIL: ItemFieldType.Email,
  CONCEALED: ItemFieldType.Concealed,
  URL: ItemFieldType.Url,
  OTP: ItemFieldType.Totp,
  TOTP: ItemFieldType.Totp,
  DATE: ItemFieldType.Date,
  MONTH_YEAR: ItemFieldType.MonthYear,
  MENU: ItemFieldType.Menu,
  PHONE: ItemFieldType.Phone,
  ADDRESS: ItemFieldType.Address,
  REFERENCE: ItemFieldType.Reference,
  CREDIT_CARD_TYPE: ItemFieldType.CreditCardType,
  CREDIT_CARD_NUMBER: ItemFieldType.CreditCardNumber,
  SSHKEY: ItemFieldType.SshKey,
};

const ID_PATTERN = /^[a-z0-9]{26}$/;

/**
 * Normalize an ID that goes into a request path. The SDK interpolates IDs into
 * the URL unescaped, so anything but a plain ID (`../`, `?`, a name) must not
 * get that far.
 */
function requireId(kind: "vault" | "item", value: string): string {
  const id = value.toLowerCase();
  if (!ID_PATTERN.test(id)) {
    throw new Error(
      `'${value}' is not a valid ${kind} ID. 1Password Connect needs the 26-character ID, not a name.`,
    );
  }
  return id;
}

function errorStatus(error: unknown): number | undefined {
  const { status, response } = (error ?? {}) as {
    status?: unknown;
    response?: { status?: unknown };
  };
  const value = status ?? response?.status;
  return typeof value === "number" ? value : undefined;
}

/**
 * Rebuild a Connect SDK error from its status and message only. The original
 * can carry the request configuration, so it is not attached as a cause.
 */
function connectError(error: unknown, token: string): Error {
  const { message, code } = (error ?? {}) as { message?: unknown; code?: unknown };
  const status = errorStatus(error);
  const detail = String(message || code || "unknown error").replaceAll(
    token,
    "[REDACTED]",
  );
  const hint =
    status === 401 || status === 403
      ? " Check OP_CONNECT_TOKEN and the vaults it can access."
      : "";
  return new Error(
    `1Password Connect request failed${status ? ` (HTTP ${status})` : ""}: ${detail}${hint}`,
  );
}

function toWebsites(urls: ConnectItem["urls"]): Website[] {
  return (urls ?? []).map((url) => ({
    url: url.href ?? "",
    label: (url as { label?: string }).label ?? "",
    autofillBehavior: AutofillBehavior.AnywhereOnWebsite,
  }));
}

function toVault(vault: ConnectVault): VaultOverview {
  const overview = {
    id: vault.id ?? "",
    title: vault.name ?? "",
    // Not part of the service account SDK's type, but shown by `vault_list`.
    description: vault.description,
    type: vault.type,
    createdAt: vault.createdAt as Date,
    updatedAt: vault.updatedAt as Date,
  };
  return overview;
}

function toOverview(item: ConnectItem, vaultId: string): ItemOverview {
  return {
    id: item.id ?? "",
    title: item.title ?? "",
    category: CATEGORIES[String(item.category)] ?? ItemCategory.Unsupported,
    vaultId: item.vault?.id ?? vaultId,
    websites: toWebsites(item.urls),
    tags: item.tags ?? [],
    createdAt: item.createdAt as Date,
    updatedAt: item.updatedAt as Date,
    state: ItemState.Active,
  };
}

function isNotes(field: ConnectField): boolean {
  return String(field.purpose) === "NOTES";
}

function toField(field: ConnectField): ItemField {
  const fieldType =
    String(field.purpose) === "PASSWORD"
      ? ItemFieldType.Concealed
      : FIELD_TYPES[String(field.type)] ?? ItemFieldType.Unsupported;
  return {
    id: field.id ?? "",
    title: field.label ?? "",
    sectionId: field.section?.id,
    fieldType,
    value: field.value ?? "",
    details:
      fieldType === ItemFieldType.Totp
        ? { type: "Otp", content: { code: field.otp } }
        : undefined,
  };
}

function toItem(item: ConnectFullItem, vaultId: string): Item {
  const fields = item.fields ?? [];
  return {
    id: item.id ?? "",
    title: item.title ?? "",
    category: CATEGORIES[String(item.category)] ?? ItemCategory.Unsupported,
    vaultId: item.vault?.id ?? vaultId,
    // The service account SDK reports notes separately, not as a field.
    fields: fields.filter((field) => !isNotes(field)).map(toField),
    sections: (item.sections ?? []).map((section) => ({
      id: section.id ?? "",
      title: section.label ?? "",
    })),
    notes: fields.find(isNotes)?.value ?? "",
    tags: item.tags ?? [],
    websites: toWebsites(item.urls),
    version: item.version ?? 0,
    files: [],
    createdAt: item.createdAt as Date,
    updatedAt: item.updatedAt as Date,
  };
}

/** A reference that cannot be resolved, as opposed to a failed request. */
class UnresolvedReference extends Error {
  constructor(readonly detail: ResolveReferenceError) {
    super(detail.type);
  }
}

/** Pick the one entry a vault or item segment names: by ID, else by title. */
function pickOne<T extends { id: string; title: string }>(
  entries: readonly T[],
  segment: string,
  none: ResolveReferenceError,
  many: ResolveReferenceError,
): T {
  const wanted = segment.toLowerCase();
  const byId = entries.find((entry) => entry.id.toLowerCase() === wanted);
  if (byId) return byId;
  const byTitle = entries.filter((entry) => entry.title.toLowerCase() === wanted);
  if (byTitle.length === 0) throw new UnresolvedReference(none);
  if (byTitle.length > 1) throw new UnresolvedReference(many);
  return byTitle[0];
}

/** Read the value a reference's field segment points at. */
function readSecret(item: Item, fieldSegment: string): string {
  const path = parseFieldPath(fieldSegment);
  if (!path) {
    throw new UnresolvedReference({
      type: "parsing",
      message: "expected op://vault/item/[section/]field",
    });
  }
  const { sectionFound, fields } = findReferencedFields(item, path);
  if (!sectionFound) throw new UnresolvedReference({ type: "noMatchingSections" });
  if (fields.length > 1) throw new UnresolvedReference({ type: "tooManyMatchingFields" });

  if (fields.length === 0) {
    if (!path.section && !path.query && path.field.toLowerCase() === "notesplain") {
      return item.notes;
    }
    throw new UnresolvedReference({ type: "fieldNotFound" });
  }

  const [field] = fields;
  if (path.query === undefined) return field.value;

  if (!/^attribute=t?otp$/i.test(path.query)) {
    throw new UnresolvedReference({
      type: "parsing",
      message: "only ?attribute=otp is supported with 1Password Connect",
    });
  }
  if (field.details?.type !== "Otp") {
    throw new UnresolvedReference({ type: "incompatibleTOTPQueryParameterField" });
  }
  if (!field.details.content.code) {
    throw new UnresolvedReference({
      type: "unableToGenerateTotpCode",
      message: "1Password Connect returned no one-time password",
    });
  }
  return field.details.content.code;
}

/** Memoize an async lookup by key, so one bulk call fetches nothing twice. */
function memoize<T>(load: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const cache = new Map<string, Promise<T>>();
  return (key) => {
    let entry = cache.get(key);
    if (!entry) {
      entry = load(key);
      cache.set(key, entry);
    }
    return entry;
  };
}

function rejectWrite(operation: string): () => Promise<never> {
  return async () => {
    throw new Error(
      `${operation} is not available with the 1Password Connect backend, which is read-only in this server. Use a service account (OP_MCP_BACKEND=service-account) to change items.`,
    );
  };
}

/** Wrap a Connect API client as a backend. `token` is only used to scrub errors. */
export function adaptConnectApi(api: ConnectApi, token: string): OnePasswordBackend {
  async function request<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      throw connectError(error, token);
    }
  }

  async function listVaults(): Promise<VaultOverview[]> {
    return (await request(() => api.listVaults())).map(toVault);
  }

  async function listItems(vaultId: string): Promise<ItemOverview[]> {
    const id = requireId("vault", vaultId);
    const items = await request(() => api.listItems(id));
    return items.filter((item) => !item.trashed).map((item) => toOverview(item, id));
  }

  async function getItem(vaultId: string, itemId: string): Promise<Item> {
    const vault = requireId("vault", vaultId);
    const item = requireId("item", itemId);
    return toItem(await request(() => api.getItemById(vault, item)), vault);
  }

  /** Request failures reject the whole call; unresolvable references do not. */
  async function resolveAll(references: string[]): Promise<ResolveAllResponse> {
    const vaults = memoize(() => listVaults());
    const items = memoize((vaultId) => listItems(vaultId));
    const fullItems = memoize((key) => {
      const [vaultId, itemId] = key.split("/");
      return getItem(vaultId, itemId);
    });

    async function resolve(reference: string): Promise<ResolvedReference> {
      const ref = parseSecretRef(reference);
      const vault = pickOne(
        await vaults(""),
        ref.vault,
        { type: "vaultNotFound" },
        { type: "tooManyVaults" },
      );
      const overview = pickOne(
        await items(vault.id),
        ref.item,
        { type: "itemNotFound" },
        { type: "tooManyItems" },
      );
      const item = await fullItems(`${vault.id}/${overview.id}`);
      return {
        secret: readSecret(item, ref.field),
        vaultId: vault.id,
        itemId: overview.id,
      };
    }

    const individualResponses: ResolveAllResponse["individualResponses"] = {};
    await Promise.all(
      [...new Set(references)].map(async (reference) => {
        try {
          individualResponses[reference] = { content: await resolve(reference) };
        } catch (error) {
          if (!(error instanceof UnresolvedReference)) throw error;
          individualResponses[reference] = { error: error.detail };
        }
      }),
    );
    return { individualResponses };
  }

  return {
    vaults: { list: listVaults },
    items: {
      list: listItems,
      get: getItem,
      create: rejectWrite("Creating items"),
      put: rejectWrite("Updating items"),
      delete: rejectWrite("Deleting items"),
      archive: rejectWrite("Archiving items"),
    },
    secrets: { resolveAll },
  };
}

/** Create the Connect backend. Makes no request until it is first used. */
export function createConnectBackend(options: {
  host: string;
  token: string;
}): OnePasswordBackend {
  // The SDK resolves relative paths against the host, which would drop the last
  // segment of a base path (https://proxy.internal/connect) without the slash.
  const serverURL = options.host.endsWith("/") ? options.host : `${options.host}/`;
  return adaptConnectApi(
    OnePasswordConnect({ serverURL, token: options.token }),
    options.token,
  );
}
