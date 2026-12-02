/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "enabled" runs the app against MSW's mock API (never in production). */
  readonly VITE_API_MOCKING?: string;
  /** "enabled" adds the schedule-review mock handlers. */
  readonly VITE_SCHEDULE_REVIEW?: string;
  readonly VITE_APP_VERSION?: string;
  readonly VITE_SENTRY_RELEASE?: string;
}

declare module "virtual:service-icons" {
  /** Every `simple-icons` brand icon, by slug. See `service-icons-plugin.ts`. */
  const icons: Record<
    string,
    { title: string; slug: string; hex: string; path: string }
  >;
  export default icons;
}
