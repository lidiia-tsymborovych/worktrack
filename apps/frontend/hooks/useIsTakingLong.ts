"use client";

import { useEffect, useState } from "react";

/** Whether `active` has been true for longer than `delayMs` without a break. */
export const useIsTakingLong = (active: boolean, delayMs: number): boolean => {
  const [isLong, setIsLong] = useState(false);

  useEffect(() => {
    if (!active) return;

    const timer = setTimeout(() => setIsLong(true), delayMs);

    return () => {
      clearTimeout(timer);
      setIsLong(false);
    };
  }, [active, delayMs]);

  return active && isLong;
};
