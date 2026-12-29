// What the local build (`vite.local.config.ts`) bundles for `@sentry/react`.
// The local app never starts error reporting (`@/lib/error-reporting`), so
// the SDK is never loaded; this keeps its half a megabyte out of the
// `archestra` program.
export {};
