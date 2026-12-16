/** Warns that the running build is a release candidate, which is unstable. */
export function ReleaseCandidateBanner({ version }: { version?: string }) {
  if (!version || !RC_VERSION.test(version)) {
    return null;
  }

  return (
    <output className="flex items-center justify-between gap-4 bg-amber-100 dark:bg-amber-900/40 border-b border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-100 px-4 py-2 text-sm font-medium">
      <span>
        This is a release candidate ({version}). It&apos;s unstable: features
        may change or break between releases.
      </span>
      <a
        href={STABLE_RELEASES_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="shrink-0 font-semibold underline"
      >
        Stable releases ↗
      </a>
    </output>
  );
}

const STABLE_RELEASES_URL =
  "https://github.com/archestra-ai/archestra/releases";

// Release candidates are tagged X.Y.Z-rc.N (with or without a leading v).
const RC_VERSION = /^v?\d+\.\d+\.\d+-rc\.\d+$/;
