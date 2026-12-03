import * as SecureStore from "expo-secure-store";

const KEY = "hark.pairing";

export interface Pairing {
  baseUrl: string;
  token: string;
}

/** The gateway address and device token, in the Keychain / Keystore. */
export const pairingStore = {
  async load(): Promise<Pairing | null> {
    try {
      const raw = await SecureStore.getItemAsync(KEY);
      const parsed = raw ? (JSON.parse(raw) as Partial<Pairing>) : null;
      return parsed?.baseUrl && parsed.token
        ? { baseUrl: parsed.baseUrl, token: parsed.token }
        : null;
    } catch {
      return null;
    }
  },
  async save(pairing: Pairing | null): Promise<void> {
    if (pairing)
      await SecureStore.setItemAsync(KEY, JSON.stringify(pairing), {
        keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
      });
    else await SecureStore.deleteItemAsync(KEY);
  },
};
