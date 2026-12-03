import { describeError, HarkApi } from "@hark/core";
import { useCallback, useEffect, useMemo, useState } from "react";

import { deviceName, tokenStore } from "../lib/device";

/** The device token for this browser, and pairing from a code or a `/#pair=CODE` link. */
export function usePairing() {
  const [token, setToken] = useState(() => tokenStore.get());
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pair = useCallback(async (code: string) => {
    const next = await new HarkApi({ baseUrl: window.location.origin }).pair(
      code.trim(),
      deviceName(),
    );
    tokenStore.set(next);
    setToken(next);
  }, []);

  const unpair = useCallback(() => {
    tokenStore.set(null);
    setToken(null);
  }, []);

  useEffect(() => {
    const code = new URLSearchParams(window.location.hash.slice(1)).get("pair");
    if (!code) return;
    history.replaceState(null, "", window.location.pathname);
    setPending(true);
    pair(code)
      .catch((failure) => setError(describeError(failure)))
      .finally(() => setPending(false));
  }, [pair]);

  const api = useMemo(
    () => (token ? new HarkApi({ baseUrl: window.location.origin, token }) : null),
    [token],
  );
  return { api, pair, unpair, pending, error };
}
