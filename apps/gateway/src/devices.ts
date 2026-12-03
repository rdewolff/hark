import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";

import type { CredentialStore, Device } from "./state.ts";

/** Crockford base32: no I, L, O or U, so codes read aloud and typed without ambiguity. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const PAIRING_CODE_LENGTH = 8;
export const PAIRING_TTL_MS = 5 * 60_000;
const LAST_SEEN_EVERY_MS = 60 * 60_000;

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
}

export function formatCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export function createPairingCode(
  store: CredentialStore,
  now = Date.now(),
): { code: string; expiresAt: string } {
  let code = "";
  for (let i = 0; i < PAIRING_CODE_LENGTH; i += 1) code += ALPHABET[randomInt(ALPHABET.length)];
  const expiresAt = new Date(now + PAIRING_TTL_MS).toISOString();
  store.update((current) => ({
    ...current,
    pairing: [
      ...current.pairing.filter((entry) => Date.parse(entry.expiresAt) > now),
      { codeSha256: sha256(code), expiresAt },
    ],
  }));
  return { code, expiresAt };
}

/** Exchanges a pairing code for a device token. The code works once. */
export function redeemPairingCode(
  store: CredentialStore,
  code: string,
  deviceName: string,
  now = Date.now(),
): { token: string; device: Device } | null {
  const hash = sha256(normalizeCode(code));
  const match = store
    .read()
    .pairing.find((entry) => entry.codeSha256 === hash && Date.parse(entry.expiresAt) > now);
  if (!match) return null;
  const token = randomBytes(32).toString("base64url");
  const device: Device = {
    id: randomBytes(4).toString("hex"),
    name: deviceName.trim().slice(0, 80) || "Device",
    tokenSha256: sha256(token),
    createdAt: new Date(now).toISOString(),
    lastSeenAt: new Date(now).toISOString(),
  };
  store.update((current) => ({
    ...current,
    pairing: current.pairing.filter(
      (entry) => entry.codeSha256 !== hash && Date.parse(entry.expiresAt) > now,
    ),
    devices: [...current.devices, device],
  }));
  return { token, device };
}

export function authenticate(
  store: CredentialStore,
  token: string | undefined,
  now = Date.now(),
): Device | null {
  if (!token) return null;
  const presented = Buffer.from(sha256(token), "hex");
  const device = store.read().devices.find((candidate) => {
    const stored = Buffer.from(candidate.tokenSha256, "hex");
    return stored.length === presented.length && timingSafeEqual(stored, presented);
  });
  if (!device) return null;
  if (!device.lastSeenAt || now - Date.parse(device.lastSeenAt) > LAST_SEEN_EVERY_MS) {
    const seen = new Date(now).toISOString();
    store.update((current) => ({
      ...current,
      devices: current.devices.map((d) => (d.id === device.id ? { ...d, lastSeenAt: seen } : d)),
    }));
  }
  return device;
}

export function revokeDevice(store: CredentialStore, id: string): boolean {
  let found = false;
  store.update((current) => {
    found = current.devices.some((device) => device.id === id);
    return { ...current, devices: current.devices.filter((device) => device.id !== id) };
  });
  return found;
}

/** A sliding window: at most `limit` recorded events per `windowMs`. */
export class RateLimit {
  private attempts: number[] = [];
  private readonly limit: number;
  private readonly windowMs: number;

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  blocked(now = Date.now()): boolean {
    this.attempts = this.attempts.filter((at) => now - at < this.windowMs);
    return this.attempts.length >= this.limit;
  }

  record(now = Date.now()): void {
    this.attempts.push(now);
  }
}
