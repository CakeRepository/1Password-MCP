/**
 * Connect backend tests. They run the real tools, resources, `getClient()` and
 * Connect SDK against a local HTTP server that plays a Connect server, so the
 * requests, normalization and token handling are all exercised. No real token
 * or vault is involved.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@1password/sdk";
import { McpServer } from "@modelcontextprotocol/server";
import { getClient, resetClient } from "../src/client.js";
import { getConfig, resetConfig } from "../src/config.js";
import { registerAllResources } from "../src/resources/index.js";
import { registerAllTools } from "../src/tools/index.js";

vi.mock("@1password/sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@1password/sdk")>()),
  createClient: vi.fn(),
}));

const TOKEN = "dummy-connect-token-0123456789";
const id = (name: string) => name.padEnd(26, "0");

const AUTOMATION = id("vaultautomation");
const PROD = id("vaultprod");
const TWIN_A = id("vaulttwina");
const TWIN_B = id("vaulttwinb");
const DB = id("itemdb");
const DUP_A = id("itemdupa");
const DUP_B = id("itemdupb");
const TRASHED = id("itemtrashed");
const PROD_DB = id("itemproddb");

const vaults = [
  { id: AUTOMATION, name: "Automation", description: "CI secrets", type: "USER_CREATED" },
  { id: PROD, name: "Prod", type: "USER_CREATED" },
  { id: TWIN_A, name: "Twin", type: "USER_CREATED" },
  { id: TWIN_B, name: "twin", type: "USER_CREATED" },
];

const item = (itemId: string, vaultId: string, title: string, extra: object = {}) => ({
  id: itemId,
  title,
  vault: { id: vaultId },
  category: "LOGIN",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-02T00:00:00Z",
  ...extra,
});

const items = [
  item(DB, AUTOMATION, "Database", {
    category: "API_CREDENTIAL",
    tags: ["ci"],
    urls: [{ primary: true, href: "https://db.example.com" }],
    sections: [
      { id: "secprimary", label: "Primary" },
      { id: "secreplica", label: "Replica" },
    ],
    fields: [
      { id: "username", type: "STRING", purpose: "USERNAME", label: "username", value: "admin" },
      // Wrong type on purpose: the purpose alone must be enough to conceal it.
      { id: "password", type: "STRING", purpose: "PASSWORD", label: "password", value: "builtin-pw" },
      { id: "notesPlain", type: "STRING", purpose: "NOTES", label: "notesPlain", value: "some notes" },
      { id: "f1", type: "CONCEALED", label: "key", value: "primary-key", section: { id: "secprimary" } },
      { id: "f2", type: "CONCEALED", label: "key", value: "replica-key", section: { id: "secreplica" } },
      { id: "f3", type: "CONCEALED", label: "password", value: "replica-pw", section: { id: "secreplica" } },
      { id: "f4", type: "OTP", label: "code", value: "otpauth://totp/x?secret=SEED", totp: "123456" },
      { id: "f5", type: "SOMETHING_NEW", label: "mystery", value: "mystery-value" },
      { id: "f6", type: "CREDIT_CARD_NUMBER", label: "card", value: "4111-card" },
    ],
  }),
  item(DUP_A, AUTOMATION, "Duplicate"),
  item(DUP_B, AUTOMATION, "duplicate"),
  item(TRASHED, AUTOMATION, "Old", { trashed: true }),
  item(PROD_DB, PROD, "Database", {
    fields: [{ id: "password", type: "CONCEALED", purpose: "PASSWORD", label: "password", value: "prod-pw" }],
  }),
];

let http: Server;
let host: string;
let requests: Array<{ method?: string; url?: string }>;
/** Makes the server answer every request with this error. */
let failure: { status: number; message: string } | undefined;

beforeAll(async () => {
  http = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (failure) return reply(failure.status, failure);
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      return reply(401, { status: 401, message: "Invalid token signature" });
    }
    // Served under a base path too, as behind a reverse proxy.
    const path = (req.url ?? "").replace(/^\/connect/, "");
    if (/^\/v1\/vaults\/?$/.test(path)) return reply(200, vaults);
    const match = /^\/v1\/vaults\/([^/]+)\/items(?:\/([^/]+))?\/?$/.exec(path);
    if (match?.[2]) {
      const found = items.find((i) => i.vault.id === match[1] && i.id === match[2]);
      return found ? reply(200, found) : reply(404, { status: 404, message: "item not found" });
    }
    if (match) {
      // Like the real API, the list has overviews: no fields or sections.
      return reply(
        200,
        items
          .filter((i) => i.vault.id === match[1])
          .map((i) => ({ ...i, fields: undefined, sections: undefined })),
      );
    }
    return reply(404, { status: 404, message: "not found" });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  host = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});

afterAll(() => new Promise((resolve) => http.close(resolve)));

const originalEnv = { ...process.env };
let stderr: string;
let tools: Map<string, (args: any) => Promise<any>>;
let resources: Map<string, (...args: any[]) => Promise<any>>;

function configure(env: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfig();
  resetClient();
}

beforeEach(() => {
  vi.mocked(createClient).mockReset();
  requests = [];
  failure = undefined;
  stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
  configure({
    OP_MCP_BACKEND: "connect",
    OP_CONNECT_HOST: host,
    OP_CONNECT_TOKEN: TOKEN,
    OP_SERVICE_ACCOUNT_TOKEN: undefined,
    OP_MCP_ALLOWED_VAULTS: undefined,
    MCP_LOG_LEVEL: "debug",
    NO_PROXY: "127.0.0.1",
  });

  const server = new McpServer({ name: "test", version: "0.0.0" });
  tools = new Map();
  resources = new Map();
  vi.spyOn(server, "registerTool").mockImplementation(((name: string, _: any, handler: any) => {
    tools.set(name, handler);
  }) as any);
  vi.spyOn(server, "registerResource").mockImplementation(((name: string, _: any, __: any, handler: any) => {
    resources.set(name, handler);
  }) as any);
  registerAllTools(server);
  registerAllResources(server);
});

afterEach(() => {
  // Whatever a test did, the token must never have been logged.
  expect(stderr).not.toContain(TOKEN);
  vi.restoreAllMocks();
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
  resetConfig();
  resetClient();
});

/** Call a tool; returns its parsed JSON, or its error text as `error`. */
async function call(name: string, args: object = {}): Promise<any> {
  const result = await tools.get(name)!(args);
  const { text } = result.content[0];
  expect(text).not.toContain(TOKEN);
  return result.isError ? { error: text } : JSON.parse(text);
}

const read = (secretReference: string) => call("password_read", { secretReference, reveal: true });

describe("backend selection", () => {
  it("uses the service account by default, even when Connect variables are set", async () => {
    const client = { vaults: { list: vi.fn().mockResolvedValue([]) } };
    vi.mocked(createClient).mockResolvedValue(client as any);
    configure({ OP_MCP_BACKEND: undefined, OP_SERVICE_ACCOUNT_TOKEN: "ops_dummy" });

    expect(await getClient()).toBe(client);
    expect(vi.mocked(createClient).mock.calls[0][0]).toMatchObject({ auth: "ops_dummy" });
    expect(requests).toEqual([]);
  });

  it.each([
    ["no host", { OP_CONNECT_HOST: undefined }, "requires OP_CONNECT_HOST to be set"],
    ["no token", { OP_CONNECT_TOKEN: undefined }, "requires OP_CONNECT_TOKEN to be set"],
    ["blank token", { OP_CONNECT_TOKEN: "  " }, "requires OP_CONNECT_TOKEN to be set"],
    ["neither", { OP_CONNECT_HOST: undefined, OP_CONNECT_TOKEN: undefined }, "OP_CONNECT_HOST and OP_CONNECT_TOKEN"],
    ["a host without a scheme", { OP_CONNECT_HOST: "connect.internal:8080" }, "must be an http:// or https:// URL"],
    ["a host with credentials", { OP_CONNECT_HOST: "http://u:hunter2@connect" }, "must not contain credentials"],
    ["an unknown backend", { OP_MCP_BACKEND: "conect" }, "Unknown OP_MCP_BACKEND 'conect'"],
  ])("fails clearly with %s, without using the service account", async (_label, env, message) => {
    configure({ OP_SERVICE_ACCOUNT_TOKEN: "ops_dummy", ...env });

    const { error } = await call("vault_list");

    expect(error).toContain(message);
    expect(error).not.toContain("hunter2");
    expect(createClient).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it("reports failed authentication without falling back or leaking the token", async () => {
    const wrongToken = "wrong-connect-token-987654";
    configure({ OP_CONNECT_TOKEN: wrongToken, OP_SERVICE_ACCOUNT_TOKEN: "ops_dummy" });

    const { error } = await call("vault_list");

    expect(error).toContain("HTTP 401");
    expect(error).toContain("Check OP_CONNECT_TOKEN");
    expect(error + stderr).not.toContain(wrongToken);
    expect(createClient).not.toHaveBeenCalled();
  });

  it("reports an unreachable server without falling back", async () => {
    configure({ OP_CONNECT_HOST: "http://127.0.0.1:1", OP_SERVICE_ACCOUNT_TOKEN: "ops_dummy" });

    expect((await call("vault_list")).error).toContain("1Password Connect request failed");
    expect(createClient).not.toHaveBeenCalled();
  });

  it("scrubs the token from an error message the server echoes back", async () => {
    failure = { status: 500, message: `bad request with ${TOKEN}` };
    expect((await call("vault_list")).error).toContain("[REDACTED]");
  });

  it("keeps the base path of a Connect host behind a proxy", async () => {
    configure({ OP_CONNECT_HOST: `${host}/connect` });
    expect((await call("vault_list")).vaults).toHaveLength(vaults.length);
    expect(requests[0].url).toMatch(/^\/connect\/v1\/vaults/);
  });

  it("shows the backend, but no host or token, in the config resource", async () => {
    const result = await resources.get("server-config")!(new URL("onepassword://config"));
    const { text } = result.contents[0];
    expect(JSON.parse(text)).toMatchObject({ backend: "connect", tokenSource: "env" });
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(host);
    expect(getConfig().serviceAccountToken).toBeUndefined();
  });
});

describe("discovery", () => {
  it("lists vaults with names, descriptions and types", async () => {
    expect((await call("vault_list")).vaults[0]).toEqual({
      id: AUTOMATION,
      name: "Automation",
      description: "CI secrets",
      type: "USER_CREATED",
    });
  });

  it("lists items with normalized categories and leaves out trashed ones", async () => {
    const result = await call("item_list", { vaultId: AUTOMATION });
    expect(result.items.map((i: any) => i.id)).toEqual([DB, DUP_A, DUP_B]);
    expect(result.items[0]).toMatchObject({
      category: "ApiCredentials",
      tags: ["ci"],
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
  });

  it("looks items up by title", async () => {
    const result = await call("item_lookup", { vaultId: AUTOMATION, query: "data" });
    expect(result.items).toEqual([
      { id: DB, title: "Database", category: "ApiCredentials", vaultId: AUTOMATION },
    ]);
  });

  it("serves the vault-items resource", async () => {
    const result = await resources.get("vault-items")!(
      new URL(`onepassword://vaults/${PROD}/items`),
      { vaultId: PROD },
    );
    expect(JSON.parse(result.contents[0].text).items).toHaveLength(1);
  });

  it.each(["Automation", "../vaults", `${AUTOMATION}/items?x=`])(
    "never puts a non-ID vault value (%s) in a request path",
    async (vaultId) => {
      expect((await call("item_list", { vaultId })).error).toContain("not a valid vault ID");
      expect(requests).toEqual([]);
    },
  );

  it("never puts a non-ID item value in a request path", async () => {
    const { error } = await call("item_get", { vaultId: AUTOMATION, itemId: `../../${PROD}` });
    expect(error).toContain("not a valid item ID");
    expect(requests).toEqual([]);
  });
});

describe("item_get", () => {
  const valuesById = (result: any) =>
    Object.fromEntries(result.fields.map((f: any) => [f.id, f.value]));

  it("conceals every secret-bearing value, including unknown types", async () => {
    const result = await call("item_get", { vaultId: AUTOMATION, itemId: DB });

    expect(valuesById(result)).toEqual({
      username: "admin",
      password: "[concealed]",
      f1: "[concealed]",
      f2: "[concealed]",
      f3: "[concealed]",
      f4: "[concealed]",
      f5: "[concealed]",
      f6: "[concealed]",
    });
    expect(result).toMatchObject({
      title: "Database",
      notes: "some notes",
      websites: ["https://db.example.com"],
      sections: [
        { id: "secprimary", title: "Primary" },
        { id: "secreplica", title: "Replica" },
      ],
    });
  });

  it("returns values with reveal", async () => {
    const result = await call("item_get", { vaultId: AUTOMATION, itemId: DB, reveal: true });
    expect(valuesById(result)).toMatchObject({ password: "builtin-pw", f1: "primary-key" });
  });
});

describe("secret references", () => {
  it.each([
    ["by name", "op://Automation/Database/username", "admin"],
    ["case-insensitively", "op://automation/DATABASE/UserName", "admin"],
    ["by ID", `op://${AUTOMATION}/${DB}/f1`, "primary-key"],
    ["by section name", "op://Automation/Database/Primary/key", "primary-key"],
    ["by section ID", "op://Automation/Database/secreplica/key", "replica-key"],
    ["a built-in field over a same-named custom one", "op://Automation/Database/password", "builtin-pw"],
    ["a same-named custom field through its section", "op://Automation/Database/Replica/password", "replica-pw"],
    ["notes", "op://Automation/Database/notesPlain", "some notes"],
    ["a current one-time password", "op://Automation/Database/code?attribute=otp", "123456"],
  ])("resolves %s", async (_label, reference, value) => {
    expect(await read(reference)).toEqual({ value });
  });

  it.each([
    ["vault", "op://Twin/Database/password", "tooManyVaults"],
    ["item", "op://Automation/Duplicate/password", "tooManyItems"],
    ["field", "op://Automation/Database/key", "tooManyMatchingFields"],
  ])("rejects an ambiguous %s", async (_label, reference, reason) => {
    expect((await read(reference)).error).toContain(reason);
  });

  it.each([
    ["vault", "op://Nope/Database/password", "vaultNotFound"],
    ["item", "op://Automation/Nope/password", "itemNotFound"],
    ["trashed item", "op://Automation/Old/password", "itemNotFound"],
    ["section", "op://Automation/Database/Nope/key", "noMatchingSections"],
    ["field", "op://Automation/Database/nope", "fieldNotFound"],
    ["too many segments", "op://Automation/Database/a/b/c", "parsing"],
    ["unsupported attribute", "op://Automation/Database/code?attribute=type", "parsing"],
    ["one-time password of another field", "op://Automation/Database/f1?attribute=otp", "incompatibleTOTP"],
  ])("reports an unresolvable reference: %s", async (_label, reference, reason) => {
    expect((await read(reference)).error).toContain(reason);
  });

  it("does not return the value unless asked to reveal it", async () => {
    expect(
      await call("password_read", { secretReference: "op://Automation/Database/password" }),
    ).toEqual({ resolved: true });
  });

  it("checks a section-qualified reference and describes the right field", async () => {
    const result = await call("op_check_ref", {
      secretReference: "op://Automation/Database/Replica/key",
    });
    expect(result.field).toEqual({
      id: "f2",
      title: "key",
      type: "Concealed",
      section: "secreplica",
    });
    expect(JSON.stringify(result)).not.toContain("replica-key");
  });
});

describe("vault allow-list", () => {
  beforeEach(() => configure({ OP_MCP_ALLOWED_VAULTS: "Automation" }));

  it("filters vault_list", async () => {
    expect((await call("vault_list")).vaults.map((v: any) => v.id)).toEqual([AUTOMATION]);
  });

  it.each([
    ["item_list", { vaultId: PROD }],
    ["item_lookup", { vaultId: PROD }],
    ["item_get", { vaultId: PROD, itemId: PROD_DB, reveal: true }],
    ["password_read", { vaultId: PROD, itemId: PROD_DB, reveal: true }],
    ["password_read", { secretReference: "op://Prod/Database/password", reveal: true }],
    ["op_check_ref", { secretReference: `op://${PROD}/Database/password` }],
    ["op_run", { argv: [process.execPath, "-v"], env: { X: "op://Prod/Database/password" } }],
  ])("denies %s on another vault before reading its items", async (tool, args) => {
    expect((await call(tool, args)).error).toContain("not in the allowed vault list");
    expect(requests.some(({ url }) => url?.includes(PROD))).toBe(false);
  });

  it("enforces the list on the ID a reference resolves to, not its spelling", async () => {
    // Listed by name, so a reference written with the ID fails the text check...
    expect((await read(`op://${AUTOMATION}/Database/username`)).error).toContain("not in the allowed");
    // ...and the resolved vault is accepted when the spelling matches.
    expect(await read("op://Automation/Database/username")).toEqual({ value: "admin" });
  });
});

describe("op_run", () => {
  const print = (expression: string) => [
    process.execPath,
    "-e",
    `process.stdout.write(String(${expression}))`,
  ];

  it("injects resolved secrets and redacts them from the output", async () => {
    const result = await call("op_run", {
      argv: print("process.env.KEY === 'primary-key' ? 'ok ' + process.env.KEY : 'bad'"),
      env: { KEY: "op://Automation/Database/Primary/key" },
    });
    expect(result.stdout).toBe("ok «REDACTED:KEY»");
  });

  it("fetches each vault and item once for several references", async () => {
    await call("op_run", {
      argv: print("1"),
      env: {
        A: "op://Automation/Database/username",
        B: "op://Automation/Database/password",
        C: "op://Automation/Database/Primary/key",
      },
    });
    expect(requests).toHaveLength(3); // vaults, items, the item
  });

  it.each(["connect", "service-account"])(
    "keeps the Connect settings out of the child environment (%s backend)",
    async (backend) => {
      configure({ OP_MCP_BACKEND: backend });
      const result = await call("op_run", {
        argv: print("[process.env.OP_CONNECT_TOKEN, process.env.OP_CONNECT_HOST]"),
      });
      expect(result.stdout).toBe(",");
    },
  );

  it("redacts the Connect token, encoded or not, if a command prints it", async () => {
    const base64 = Buffer.from(TOKEN).toString("base64");
    const result = await call("op_run", { argv: print(`'${TOKEN} ${base64}'`) });
    expect(result.stdout).toContain("«REDACTED:OP_CONNECT_TOKEN»");
    expect(result.stdout).not.toContain(base64);
  });

  it("runs nothing when a reference cannot be resolved", async () => {
    const { error } = await call("op_run", {
      argv: print("1"),
      env: { X: "op://Automation/Duplicate/password" },
    });
    expect(error).toContain("tooManyItems");
  });
});

describe("writes", () => {
  it.each([
    ["password_create", { vaultId: AUTOMATION, title: "x", password: "pw" }],
    ["note_create", { vaultId: AUTOMATION, title: "x", notes: "n" }],
    ["password_update", { vaultId: AUTOMATION, itemId: DB, newPassword: "pw" }],
    ["item_edit", { vaultId: AUTOMATION, itemId: DB, title: "x" }],
    ["item_archive", { vaultId: AUTOMATION, itemId: DB }],
    ["item_delete", { vaultId: AUTOMATION, itemId: DB }],
  ])("%s is refused with a clear error", async (tool, args) => {
    expect((await call(tool, args)).error).toContain("read-only");
    expect(requests.every(({ method }) => method === "GET")).toBe(true);
  });
});
