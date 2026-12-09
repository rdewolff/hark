import { requireOptionalNativeModule } from "expo";

import type { Pairing } from "./storage";

/**
 * Hands the pairing to the Apple Watch relay (modules/hark-watch, iOS only). The relay keeps its
 * own copy in the Keychain, since it answers the watch without JavaScript and often with the phone
 * locked, and passes the address and token on to the watch. Elsewhere this does nothing.
 */
interface WatchModule {
  setPairing(baseUrl: string, token: string): void;
  clearPairing(): void;
}

const watch = requireOptionalNativeModule<WatchModule>("HarkWatch");

export function shareWithWatch(pairing: Pairing | null): void {
  if (!watch) return;
  if (pairing) watch.setPairing(pairing.baseUrl, pairing.token);
  else watch.clearPairing();
}
