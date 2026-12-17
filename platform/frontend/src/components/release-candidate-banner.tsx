/** Warns that the running build is a release candidate, which is unstable. */
export function ReleaseCandidateBanner({ version }: { version?: string }) {
  if (!version || !RC_VERSION.test(version)) {
    return null;
  }

  return (
    <output className="block bg-amber-100 dark:bg-amber-900/40 border-b border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-100 px-4 py-2 text-sm font-medium">
      This is a release candidate ({version}). It&apos;s unstable: features may
      change or break between releases.
    </output>
  );
}

// Release candidates are tagged X.Y.Z-rc.N (with or without a leading v).
const RC_VERSION = /^v?\d+\.\d+\.\d+-rc\.\d+$/;
