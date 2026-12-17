"use client";

import { useEffect, useRef, useState } from "react";
import {
  defaultProgramTarget,
  type ProgramTarget,
} from "../connect-program.utils";
import { detectPlatform } from "../platform.utils";

/**
 * The system the app is downloaded for: this browser's, until the person
 * picks another. A browser that tells its processor (Chromium's client hints)
 * refines the first guess, unless the person already picked. The third value
 * says whether the browser told its processor.
 */
export function useProgramTarget(): [
  ProgramTarget,
  (target: ProgramTarget) => void,
  boolean,
] {
  const [target, setTarget] = useState<ProgramTarget>(() =>
    defaultProgramTarget({ platform: detectPlatform(), architecture: null }),
  );
  const [known, setKnown] = useState(false);
  const picked = useRef(false);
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
        if (!current || picked.current) return;
        if (values.architecture) setKnown(true);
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
  return [
    target,
    (next) => {
      picked.current = true;
      setTarget(next);
    },
    known,
  ];
}
