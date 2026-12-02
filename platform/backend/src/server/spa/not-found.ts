/**
 * The page for a URL that is neither a page of the app nor a backend
 * endpoint. It is the same for every visitor and reads nothing about them:
 * no session, no organization, no boot data. A browser opening such a URL
 * gets the app and its own not-found page instead (see `sendNotFound`); this
 * one answers everything else, and looks like it.
 */
export const NOT_FOUND_DOCUMENT = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="robots" content="noindex">
    <meta name="color-scheme" content="light dark">
    <title>Page not found</title>
    <link rel="icon" href="/favicon.ico">
    <style>
      :root { color-scheme: light dark; --fg: #18181b; --muted: #71717a; --bg: #ffffff; --border: #e4e4e7; --ghost: rgba(24, 24, 27, 0.08); }
      @media (prefers-color-scheme: dark) {
        :root { --fg: #fafafa; --muted: #a1a1aa; --bg: #09090b; --border: #27272a; --ghost: rgba(250, 250, 250, 0.05); }
      }
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--fg); font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
      main { display: flex; flex-direction: column; align-items: center; gap: 12px; max-width: 32rem; padding: 0 24px; text-align: center; }
      .code { margin: 0; font-size: clamp(10rem, 28vw, 12rem); font-weight: 700; line-height: 1; color: var(--ghost); user-select: none; }
      h1 { margin: -24px 0 0; font-size: 1.5rem; font-weight: 600; letter-spacing: -0.025em; }
      p { margin: 0; font-size: 0.875rem; color: var(--muted); }
      a.home { margin-top: 20px; display: inline-flex; align-items: center; justify-content: center; width: 100%; max-width: 20rem; height: 2.5rem; box-sizing: border-box; border: 1px solid var(--border); border-radius: 0.375rem; color: var(--fg); font-size: 0.875rem; font-weight: 500; text-decoration: none; }
      a.home:hover { background: var(--ghost); }
    </style>
  </head>
  <body>
    <main>
      <p class="code" aria-hidden="true">404</p>
      <h1>Page Not Found</h1>
      <p>This address does not exist.</p>
      <a class="home" href="/chat">Go to Chat</a>
    </main>
  </body>
</html>
`;
