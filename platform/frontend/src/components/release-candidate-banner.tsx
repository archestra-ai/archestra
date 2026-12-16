import { WEBSITE_URL } from "@archestra/shared";
import { getVisibleDocsUrl } from "@/lib/docs/docs";

/** Warns that the running build is a release candidate, which is unstable. */
export function ReleaseCandidateBanner({ version }: { version?: string }) {
  if (!version || !RC_VERSION.test(version)) {
    return null;
  }

  // The website's Self-hosted section, on its Production (Helm) tab: the
  // stable install. Hidden under full white-labeling, like docs links.
  const stableInstallUrl = getVisibleDocsUrl(
    `${WEBSITE_URL}/#self-hosted-production`,
  );

  return (
    <output className="flex items-center justify-between gap-4 bg-amber-100 dark:bg-amber-900/40 border-b border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-100 px-4 py-2 text-sm font-medium">
      <span>
        This is a release candidate ({version}). It&apos;s unstable: features
        may change or break between releases.
      </span>
      {stableInstallUrl && (
        <a
          href={stableInstallUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="shrink-0 font-semibold underline"
        >
          Install stable ↗
        </a>
      )}
    </output>
  );
}

// Release candidates are tagged X.Y.Z-rc.N (with or without a leading v).
const RC_VERSION = /^v?\d+\.\d+\.\d+-rc\.\d+$/;
