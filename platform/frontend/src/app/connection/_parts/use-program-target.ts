"use client";

import { useEffect, useState } from "react";
import {
  defaultProgramTarget,
  type ProgramTarget,
} from "../connect-program.utils";
import { detectPlatform } from "../platform.utils";

/**
 * The system the app is downloaded for: this browser's. A browser that tells
 * its processor (Chromium's client hints) refines the first guess; others get
 * the processor most computers of their system have.
 */
export function useProgramTarget(): ProgramTarget {
  const [target, setTarget] = useState<ProgramTarget>(() =>
    defaultProgramTarget({ platform: detectPlatform(), architecture: null }),
  );
  useEffect(() => {
    const hints = (
      navigator as Navigator & {
        userAgentData?: {
          getHighEntropyValues?: (
            hints: string[],
          ) => Promise<{ architecture?: string }>;
        };
      }
    ).userAgentData;
    if (!hints?.getHighEntropyValues) return;
    let current = true;
    hints
      .getHighEntropyValues(["architecture"])
      .then((values) => {
        if (!current) return;
        setTarget(
          defaultProgramTarget({
            platform: detectPlatform(),
            architecture: values.architecture ?? null,
          }),
        );
      })
      // Without the hint the first guess stands.
      .catch(() => {});
    return () => {
      current = false;
    };
  }, []);
  return target;
}
