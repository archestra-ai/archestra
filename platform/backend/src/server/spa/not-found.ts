/**
 * The page for a URL that is neither a page of the app nor a backend
 * endpoint. It is the same for every visitor and reads nothing about them:
 * no session, no organization, no boot data. The app's own not-found page
 * (with the signed-in shell around it) is for links followed inside the app.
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
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: ui-sans-serif, system-ui, sans-serif; }
      main { text-align: center; padding: 24px; }
      h1 { font-size: 20px; margin: 0 0 8px; }
      p { margin: 0 0 16px; opacity: 0.7; }
    </style>
  </head>
  <body>
    <main>
      <h1>Page not found</h1>
      <p>This address does not exist.</p>
      <a href="/">Go to the home page</a>
    </main>
  </body>
</html>
`;
