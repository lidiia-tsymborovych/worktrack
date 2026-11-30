"use client";

import { useEffect, useEffectEvent, useState } from "react";

const HEALTH_URL = "/api/backend/health";
const CHECK_TIMEOUT_MS = 5_000;
const CHECK_INTERVAL_MS = 5_000;
const GIVE_UP_AFTER_MS = 2 * 60_000;

/**
 * - `checking`: the first look at the backend is under way.
 * - `up`: the backend answers, so the failure was a real error.
 * - `waking`: it doesn't answer yet; checking again every few seconds.
 * - `gave-up`: it hasn't answered for two minutes; no more checks.
 */
export type BackendRecovery = "checking" | "up" | "waking" | "gave-up";

const isBackendUp = async () => {
  try {
    const res = await fetch(HEALTH_URL, {
      cache: "no-store",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });

    return res.ok;
  } catch {
    return false;
  }
};

/**
 * After a page fails, tells a backend that is waking up or down from a real
 * error. While the backend doesn't answer it keeps checking, and calls
 * `onBackendBack` once it does. `failure` is what the page threw: a new one
 * starts the checks over.
 */
export const useBackendRecovery = (
  onBackendBack: () => void,
  failure: unknown,
): BackendRecovery => {
  const [state, setState] = useState<BackendRecovery>("checking");
  const backendBack = useEffectEvent(onBackendBack);

  useEffect(() => {
    let stopped = false;
    let nextCheck: ReturnType<typeof setTimeout> | undefined;
    const startedAt = Date.now();

    const check = async (isFirst: boolean) => {
      const up = await isBackendUp();

      if (stopped) return;

      if (up) {
        if (isFirst) setState("up");
        else backendBack();
        return;
      }

      if (Date.now() - startedAt >= GIVE_UP_AFTER_MS) {
        setState("gave-up");
        return;
      }

      setState("waking");
      nextCheck = setTimeout(() => void check(false), CHECK_INTERVAL_MS);
    };

    void check(true);

    return () => {
      stopped = true;
      clearTimeout(nextCheck);
    };
  }, [failure]);

  return state;
};
