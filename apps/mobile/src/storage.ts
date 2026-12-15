import * as SecureStore from "expo-secure-store";

const KEY = "hark.pairing";
const PREFS_KEY = "hark.mobilePrefs";
const VOICE_CONSENT_KEY = "hark.voiceConsent";

export const voiceConsentStore = {
  async load(): Promise<boolean | null> {
    try {
      return (await SecureStore.getItemAsync(VOICE_CONSENT_KEY)) === "allowed";
    } catch {
      return null;
    }
  },
  async save(allowed: boolean): Promise<void> {
    await SecureStore.setItemAsync(VOICE_CONSENT_KEY, allowed ? "allowed" : "declined", {
      keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
    });
  },
};

export interface MobilePrefs {
  showCaptions: boolean;
  keepAwake: boolean;
  airPodsMute: boolean;
}

export const defaultMobilePrefs: MobilePrefs = {
  showCaptions: true,
  keepAwake: true,
  airPodsMute: false,
};

export const mobilePrefsStore = {
  async load(): Promise<MobilePrefs> {
    try {
      const raw = await SecureStore.getItemAsync(PREFS_KEY);
      const parsed = raw ? (JSON.parse(raw) as Partial<MobilePrefs> | null) : null;
      return {
        showCaptions: parsed?.showCaptions !== false,
        keepAwake: parsed?.keepAwake !== false,
        airPodsMute: parsed?.airPodsMute === true,
      };
    } catch {
      return defaultMobilePrefs;
    }
  },
  async save(prefs: MobilePrefs): Promise<void> {
    await SecureStore.setItemAsync(PREFS_KEY, JSON.stringify(prefs), {
      keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
    });
  },
};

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
