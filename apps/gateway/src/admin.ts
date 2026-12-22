import { existsSync } from "node:fs";
import type { AdminConfig, AdminStatus, DeviceInfo, T3TargetStatus } from "@hark/core/wire";
import { Hono } from "hono";
import QRCode from "qrcode";

import { createPairingCode, revokeDevice } from "./devices.ts";
import { type Gateway, GatewayError } from "./gateway.ts";
import { disableServe, enableServe, type RemoteDeps, remoteStatus } from "./remote.ts";
import type { Env } from "./server.ts";
import { type AccessLevel, revokeToken } from "./t3.ts";
import { listWslDistros, selectTarget, versionSupported } from "./t3-locate.ts";
import { type ListenStatus, parseListen, runDoctor } from "./service.ts";
import {
  type Config,
  configPath,
  InvalidFileError,
  parseConfig,
  readConfigFile,
  SealError,
  VERSION,
  writeFileAtomic,
} from "./state.ts";

/** What the admin routes work with: the running gateway and its listener. */
export interface AdminDeps {
  gateway: Gateway;
  env: NodeJS.ProcessEnv;
  listen(): ListenStatus;
  relisten(address: string): Promise<ListenStatus>;
  fetchImpl?: typeof fetch;
  webBuilt?: boolean;
}

/** "sk-…a1b2": enough to recognise a key, not enough to use it. */
export function keyHint(key: string | null | undefined): string | null {
  if (!key) return null;
  return key.length < 7 ? "…" : `${key.slice(0, 3)}…${key.slice(-4)}`;
}

function keychainFailed(error: unknown): never {
  if (error instanceof SealError)
    throw new GatewayError("keychain_failed", "Hark couldn't save to the system keychain.", 500);
  throw error;
}

function adminConfig(config: Config): AdminConfig {
  return {
    announce: config.announce,
    history: config.history,
    instructions: { base: config.instructions.base },
    limits: { ...config.limits },
    listen: config.listen,
    publicUrl: config.publicUrl,
    t3Home: config.t3Home,
    t3Target: config.t3Target,
  };
}

const EDITABLE = new Set([
  "announce",
  "history",
  "instructions",
  "limits",
  "listen",
  "publicUrl",
  "t3Home",
  "t3Target",
]);

/** The T3 Code part of the status. Targets are located at most every 2 seconds. */
async function t3Status(deps: AdminDeps): Promise<AdminStatus["t3"]> {
  const { gateway } = deps;
  const config = gateway.config;
  const targets = await gateway.targets(2_000);
  const selected = selectTarget(targets, config.t3Target);
  const grant = gateway.credentials.read().t3;
  const signedIn = grant !== null && Date.parse(grant.expiresAt) > Date.now();
  const native = targets.find((target) => target.kind === "native");
  return {
    targets: targets.map((target): T3TargetStatus => ({
      id: target.id,
      kind: target.kind,
      label: target.label,
      running: target.running,
      serverVersion: target.serverVersion,
      supported: versionSupported(target.serverVersion),
      selfSignIn: target.cli !== null,
    })),
    selected: selected?.id ?? null,
    installed: native ? existsSync(native.home) : false,
    signedIn,
    access: grant?.access ?? null,
    expiresAt: grant?.expiresAt ?? null,
    renews: gateway.renews() && Boolean(selected?.cli),
  };
}

export async function adminStatus(deps: AdminDeps): Promise<AdminStatus> {
  const { gateway } = deps;
  const store = gateway.credentials;
  const file = store.readFile();
  const credentials = store.read();
  const key = gateway.openaiKeySource();
  const keychain = store.store === "keychain";
  return {
    version: VERSION,
    home: gateway.home,
    listen: deps.listen(),
    t3: await t3Status(deps),
    openai: { configured: key !== null, source: key?.source ?? null, hint: keyHint(key?.key) },
    secrets: {
      store: store.store,
      unreadable: store.unreadable(),
      cliCopy: {
        openaiApiKey: keychain && file.openaiApiKey !== null,
        t3: keychain && file.t3 !== null,
      },
      cliCopyDetail: {
        openaiHint: keychain ? keyHint(file.openaiApiKey) : null,
        t3: keychain && file.t3 ? { access: file.t3.access, expiresAt: file.t3.expiresAt } : null,
      },
    },
    phone: { publicUrl: gateway.config.publicUrl, devices: credentials.devices.length },
  };
}

async function jsonBody(c: {
  req: { json: () => Promise<unknown> };
}): Promise<Record<string, unknown>> {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new GatewayError("bad_request", "A JSON object is required.", 400);
  return body as Record<string, unknown>;
}

/** Checks a key against the model calls use: `GET {live.baseUrl}/models/{live.model}`. */
async function checkOpenAIKey(deps: AdminDeps, key: string): Promise<void> {
  const config = deps.gateway.config;
  const fetchImpl = deps.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(
      `${config.live.baseUrl}/models/${encodeURIComponent(config.live.model)}`,
      { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) },
    );
  } catch (error) {
    throw new GatewayError(
      "network",
      `Hark couldn't reach OpenAI to check the key: ${(error as Error).message}`,
      502,
    );
  }
  if (response.ok) return;
  if (response.status === 401)
    throw new GatewayError("openai_key_rejected", "OpenAI rejected the API key.", 400);
  const text = await response.text().catch(() => "");
  let detail = text.slice(0, 300);
  try {
    detail = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? detail;
  } catch {
    // not JSON
  }
  throw new GatewayError(
    "openai_model_unavailable",
    `This key can't use ${config.live.model}. ${detail}`.trim(),
    400,
  );
}

/**
 * Merges a patch into config.json, keeping the keys it does not touch, validates the result,
 * writes it, hands it to the gateway, and listens again when `listen` changed.
 */
export async function applyConfigPatch(
  deps: AdminDeps,
  patch: Record<string, unknown>,
): Promise<Config> {
  const { gateway } = deps;
  let raw: Record<string, unknown>;
  try {
    raw = readConfigFile(gateway.home);
  } catch (error) {
    if (error instanceof InvalidFileError)
      throw new GatewayError("bad_request", error.message, 400);
    throw error;
  }
  const merged: Record<string, unknown> = { ...raw };
  for (const [key, value] of Object.entries(patch)) {
    const before = raw[key];
    merged[key] =
      (key === "limits" || key === "instructions") &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      before &&
      typeof before === "object" &&
      !Array.isArray(before)
        ? { ...before, ...value }
        : value;
  }
  let next: Config;
  try {
    next = parseConfig(merged, configPath(gateway.home));
    parseListen(next.listen);
  } catch (error) {
    throw new GatewayError("bad_request", (error as Error).message, 400);
  }
  writeFileAtomic(configPath(gateway.home), `${JSON.stringify(merged, null, 2)}\n`);
  const listenChanged = next.listen !== gateway.config.listen;
  gateway.setConfig(next);
  if (listenChanged) await deps.relisten(next.listen);
  return next;
}

export function adminRoutes(deps: AdminDeps): Hono<Env> {
  const { gateway } = deps;
  const admin = new Hono<Env>();

  admin.get("/status", async (c) => c.json(await adminStatus(deps)));

  admin.post("/t3/sign-in", async (c) => {
    const body = await jsonBody(c);
    const result = await gateway.signIn({
      access: body.access as AccessLevel,
      ...(typeof body.target === "string" ? { target: body.target } : {}),
      ...(typeof body.code === "string" && body.code.trim() ? { code: body.code } : {}),
    });
    return c.json({ access: result.access, expiresAt: result.expiresAt });
  });

  // Windows: the distros `wsl.exe --list --verbose` reports, for "T3 Code runs in WSL".
  admin.get("/t3/wsl-distros", async (c) =>
    c.json({
      distros:
        (gateway.options.platform ?? process.platform) === "win32"
          ? await listWslDistros(gateway.run, deps.env)
          : [],
    }),
  );

  admin.post("/t3/sign-out", async (c) => {
    const grant = gateway.credentials.read().t3;
    if (grant) await revokeToken(grant.origin, grant.accessToken, deps.fetchImpl);
    gateway.credentials.writeSecrets({ t3: null });
    return c.body(null, 204);
  });

  admin.put("/openai-key", async (c) => {
    const body = await jsonBody(c);
    const key = typeof body.key === "string" ? body.key.trim() : "";
    if (!key) throw new GatewayError("bad_request", "An API key is required.", 400);
    if (body.force !== true) await checkOpenAIKey(deps, key);
    try {
      gateway.credentials.writeSecrets({ openaiApiKey: key });
    } catch (error) {
      keychainFailed(error);
    }
    return c.json({ hint: keyHint(key) });
  });

  admin.delete("/openai-key", (c) => {
    gateway.credentials.writeSecrets({ openaiApiKey: null });
    return c.body(null, 204);
  });

  admin.post("/credentials/adopt", (c) => {
    try {
      gateway.credentials.adoptCliCopy();
    } catch (error) {
      keychainFailed(error);
    }
    return c.body(null, 204);
  });

  admin.delete("/credentials/cli-copy", (c) => {
    gateway.credentials.clearCliCopy();
    return c.body(null, 204);
  });

  admin.post("/pairing-codes", async (c) => {
    const publicUrl = gateway.config.publicUrl;
    if (!publicUrl)
      throw new GatewayError(
        "no_public_url",
        "Phones need an HTTPS address for this computer first.",
        409,
      );
    const { code, expiresAt } = createPairingCode(gateway.credentials);
    const url = `${publicUrl.replace(/\/$/, "")}/#pair=${code}`;
    const qrSvg = await QRCode.toString(url, { type: "svg", margin: 1 });
    return c.json({ code, expiresAt, url, qrSvg }, 201);
  });

  admin.get("/devices", (c) => {
    const devices: DeviceInfo[] = gateway.credentials
      .read()
      .devices.map(({ id, name, createdAt, lastSeenAt }) => ({ id, name, createdAt, lastSeenAt }));
    return c.json({ devices });
  });

  admin.delete("/devices/:id", (c) => {
    if (!revokeDevice(gateway.credentials, c.req.param("id")))
      throw new GatewayError("not_found", "No such device.", 404);
    gateway.endRevokedCall();
    return c.body(null, 204);
  });

  admin.get("/config", (c) => c.json(adminConfig(gateway.config)));

  admin.patch("/config", async (c) => {
    const patch = await jsonBody(c);
    for (const key of Object.keys(patch))
      if (!EDITABLE.has(key))
        throw new GatewayError("bad_request", `${key} is not editable here.`, 400);
    if ("instructions" in patch) {
      const instructions = patch.instructions;
      if (
        !instructions ||
        typeof instructions !== "object" ||
        Object.keys(instructions).some((key) => key !== "base")
      )
        throw new GatewayError("bad_request", "Only the base prompt is editable here.", 400);
    }
    return c.json(adminConfig(await applyConfigPatch(deps, patch)));
  });

  const remoteDeps = (): RemoteDeps => ({
    publicUrl: gateway.config.publicUrl,
    listen: deps.listen().address,
    env: deps.env,
    platform: gateway.options.platform ?? process.platform,
    run: gateway.run,
    instance: gateway.instance,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });

  admin.get("/remote", async (c) => c.json(await remoteStatus(remoteDeps())));

  admin.post("/remote/tailscale", async (c) => {
    const url = await enableServe(remoteDeps());
    await applyConfigPatch(deps, { publicUrl: url });
    return c.json(await remoteStatus(remoteDeps()));
  });

  admin.delete("/remote/tailscale", async (c) => {
    const url = await disableServe(remoteDeps());
    if (url && gateway.config.publicUrl === url) await applyConfigPatch(deps, { publicUrl: null });
    return c.json(await remoteStatus(remoteDeps()));
  });

  admin.post("/listen/retry", async (c) => c.json(await deps.relisten(gateway.config.listen)));

  admin.post("/doctor", async (c) =>
    c.json(
      await runDoctor({
        home: gateway.home,
        env: deps.env,
        config: gateway.config,
        credentials: gateway.credentials,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.webBuilt === undefined ? {} : { webBuilt: deps.webBuilt }),
      }),
    ),
  );

  return admin;
}
