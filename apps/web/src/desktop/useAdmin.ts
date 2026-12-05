import { type AdminStatus, HarkAdmin, HarkApi } from "@hark/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/**
 * The admin API and its status, refetched after every admin call, when the window gains focus,
 * and every 2 seconds while `waiting` (a state that clears by itself is on screen).
 */
export function useAdmin(waiting: boolean) {
  const api = useMemo(() => new HarkApi({ baseUrl: window.location.origin }), []);
  const admin = useMemo(() => new HarkAdmin(api), [api]);
  const [status, setStatus] = useState<AdminStatus | null>(null);
  const [error, setError] = useState<unknown>(null);
  const alive = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const next = await admin.status();
      if (!alive.current) return null;
      setStatus(next);
      setError(null);
      return next;
    } catch (failure) {
      if (alive.current) setError(failure);
      return null;
    }
  }, [admin]);

  useEffect(() => {
    alive.current = true;
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      alive.current = false;
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => void refresh(), 2_000);
    return () => clearInterval(timer);
  }, [waiting, refresh]);

  /** Runs an admin call, then refetches the status whatever happened. */
  const act = useCallback(
    async <T>(action: (admin: HarkAdmin) => Promise<T>): Promise<T> => {
      try {
        return await action(admin);
      } finally {
        void refresh();
      }
    },
    [admin, refresh],
  );

  return { api, admin, status, error, refresh, act };
}

export type AdminState = ReturnType<typeof useAdmin>;
