import { safeStorage } from "electron";
import type { Sealer } from "@hark/gateway/lib";

/**
 * Electron `safeStorage`: the macOS login keychain (an entry tied to the signed app) or Windows
 * DPAPI. Only for a packaged, real run: development, `--self-test` and the end-to-end tests have
 * no sealer and never touch the keychain.
 */
export function safeStorageSealer(): Sealer | undefined {
  if (!safeStorage.isEncryptionAvailable()) return undefined;
  return {
    seal: (plain) => safeStorage.encryptString(plain).toString("base64"),
    open(sealed) {
      try {
        return safeStorage.decryptString(Buffer.from(sealed, "base64"));
      } catch {
        return null;
      }
    },
  };
}

/**
 * The end-to-end tests' sealer: reversible text, so the vault's code paths run with no keychain.
 * Used only when HARK_E2E=1 in an unpackaged app.
 */
export const fakeSealer: Sealer = {
  seal: (plain) => `sealed:${Buffer.from(plain).toString("base64")}`,
  open: (sealed) =>
    sealed.startsWith("sealed:") ? Buffer.from(sealed.slice(7), "base64").toString() : null,
};
