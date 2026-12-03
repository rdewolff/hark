import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  authenticate,
  createPairingCode,
  normalizeCode,
  PAIRING_TTL_MS,
  RateLimit,
  redeemPairingCode,
  revokeDevice,
} from "../src/devices.ts";
import { CredentialStore } from "../src/state.ts";

const store = () => new CredentialStore(mkdtempSync(join(tmpdir(), "hark-")));

describe("pairing", () => {
  it("redeems a code once for a token that authenticates", () => {
    const credentials = store();
    const { code } = createPairingCode(credentials);
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    const paired = redeemPairingCode(
      credentials,
      `${code.slice(0, 4).toLowerCase()}-${code.slice(4)}`,
      "Phone",
    );
    expect(paired?.device.name).toBe("Phone");
    expect(redeemPairingCode(credentials, code, "Again")).toBeNull();
    expect(authenticate(credentials, paired!.token)?.id).toBe(paired!.device.id);
    expect(authenticate(credentials, "wrong")).toBeNull();
    expect(authenticate(credentials, undefined)).toBeNull();
    expect(credentials.read().devices[0]!.tokenSha256).not.toContain(paired!.token);
    expect(statSync(credentials.path).mode & 0o777).toBe(0o600);
  });

  it("rejects expired codes", () => {
    const credentials = store();
    const now = Date.now();
    const { code } = createPairingCode(credentials, now);
    expect(redeemPairingCode(credentials, code, "Late", now + PAIRING_TTL_MS + 1)).toBeNull();
  });

  it("revokes devices", () => {
    const credentials = store();
    const paired = redeemPairingCode(credentials, createPairingCode(credentials).code, "Laptop")!;
    expect(revokeDevice(credentials, paired.device.id)).toBe(true);
    expect(authenticate(credentials, paired.token)).toBeNull();
    expect(revokeDevice(credentials, "nope")).toBe(false);
  });

  it("sees changes another process wrote", () => {
    const home = mkdtempSync(join(tmpdir(), "hark-"));
    const server = new CredentialStore(home);
    expect(server.read().pairing).toHaveLength(0);
    const { code } = createPairingCode(new CredentialStore(home));
    expect(redeemPairingCode(server, code, "Phone")).not.toBeNull();
  });

  it("normalizes look-alike characters", () => {
    expect(normalizeCode("ab0o-1il ")).toBe("AB00111");
  });

  it("rate limits within a sliding window", () => {
    const limit = new RateLimit(2, 1_000);
    expect(limit.blocked(0)).toBe(false);
    limit.record(0);
    limit.record(1);
    expect(limit.blocked(2)).toBe(true);
    expect(limit.blocked(1_001)).toBe(false);
  });
});
