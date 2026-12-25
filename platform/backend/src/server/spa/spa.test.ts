import fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import zlib, { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
  DOCUMENT_BOOT_GLOBAL,
  type DocumentBoot,
} from "@archestra/shared/document-boot";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { authPlugin } from "@/auth/fastify-plugin";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { builtFrontend, devServerFrontend } from "./frontend-build";
import { registerSpa } from "./index";

const INDEX_HTML = `<!doctype html>
<html lang="en">
  <head>
    <!--archestra-document-head-->
  </head>
  <body><div id="root"></div><script type="module" src="/assets/app-abc12345.js"></script></body>
</html>`;

const PAGES = ["/", "/auth/:path", "/chat", "/chat/:id"];

let dir: string;
let app: FastifyInstanceWithZod;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "spa-test-"));
});

afterEach(async () => {
  await app?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A frontend build as `vite build` leaves it. */
function writeBuild(
  pages: string[] = PAGES,
  preloads?: Record<string, string[]>,
): string {
  const dist = path.join(dir, "dist");
  fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
  fs.writeFileSync(path.join(dist, "index.html"), INDEX_HTML);
  fs.writeFileSync(
    path.join(dist, "routes.json"),
    JSON.stringify({ pages, preloads }),
  );
  fs.writeFileSync(path.join(dist, "assets/app-abc12345.js"), "app();");
  fs.writeFileSync(path.join(dist, "assets/app-abc12345.js.map"), "{}");
  fs.writeFileSync(
    path.join(dist, "assets/app-abc12345.js.br"),
    zlib.brotliCompressSync("app();"),
  );
  fs.writeFileSync(path.join(dist, "logo.svg"), "<svg/>");
  return dist;
}

/** The server as it starts: the auth hook, an API route, then the frontend. */
async function start(
  frontend = builtFrontend(writeBuild()),
): Promise<FastifyInstanceWithZod> {
  app = createFastifyInstance();
  await app.register(authPlugin);
  app.get("/api/private", async () => ({ secret: true }));
  await registerSpa(app, frontend);
  await app.ready();
  return app;
}

function bootOf(html: string): DocumentBoot {
  const script = new RegExp(
    `<script>window\\["${DOCUMENT_BOOT_GLOBAL}"\\]=(.*?)</script>`,
  ).exec(html);
  if (!script) throw new Error("The document carries no boot script");
  return JSON.parse(script[1]) as DocumentBoot;
}

describe("pages", () => {
  test("a page's URL gets the document, signed in or not", async () => {
    await start();

    const response = await app.inject({ method: "GET", url: "/chat/abc?x=1" });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(response.body).toContain('<html lang="en" class="theme-');
    expect(response.body).toContain("/assets/app-abc12345.js");
    expect(bootOf(response.body)).toMatchObject({
      hasSessionCookie: false,
      shell: null,
    });
  });

  test("a page's document names that page's code, and no other's", async () => {
    await start(
      builtFrontend(
        writeBuild(PAGES, {
          "/chat/:id": [
            "/assets/conversation-abc12345.js",
            "/assets/conversation-abc12345.css",
            // Not a built script or stylesheet: never written into a page.
            'https://example.com/x.js"><script>alert(1)</script>',
            "/api/private",
          ],
          "/chat": ["/assets/new-chat-abc12345.js"],
        }),
      ),
    );

    const response = await app.inject({ method: "GET", url: "/chat/abc" });

    expect(response.body).toContain(
      '<link rel="modulepreload" crossorigin href="/assets/conversation-abc12345.js">',
    );
    expect(response.body).toContain(
      '<link rel="preload" as="style" crossorigin href="/assets/conversation-abc12345.css">',
    );
    expect(response.body).not.toContain("new-chat-abc12345.js");
    expect(response.body).not.toContain("example.com");
    expect(response.body).not.toContain('href="/api/private"');
  });

  test("no cache keeps a document, which can carry a visitor's session", async () => {
    await start();

    const response = await app.inject({ method: "GET", url: "/chat" });

    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
  });

  test("the document is compressed for a browser that accepts it", async () => {
    // A document the size of a real one: a tiny one is sent as it is.
    const dist = writeBuild();
    fs.writeFileSync(
      path.join(dist, "index.html"),
      INDEX_HTML.replace(
        "<body>",
        `<body><!-- ${"page data ".repeat(300)} -->`,
      ),
    );
    await start(builtFrontend(dist));

    const [brotli, gzip, plain] = await Promise.all(
      ["br, gzip", "gzip", ""].map((accept) =>
        app.inject({
          method: "GET",
          url: "/chat",
          headers: accept ? { "accept-encoding": accept } : {},
        }),
      ),
    );

    expect(brotli.headers["content-encoding"]).toBe("br");
    expect(gzip.headers["content-encoding"]).toBe("gzip");
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(brotliDecompressSync(brotli.rawPayload).toString()).toBe(plain.body);
    expect(gunzipSync(gzip.rawPayload).toString()).toBe(plain.body);
    for (const response of [brotli, gzip, plain]) {
      expect(response.headers.vary).toBe("Accept-Encoding");
      expect(response.headers["cache-control"]).toBe("private, no-store");
    }
  });

  test("a session cookie that names no session gets the document without a seed", async () => {
    await start();

    const response = await app.inject({
      method: "GET",
      url: "/chat",
      headers: { cookie: "archestra.session_token=not-a-session" },
    });

    expect(response.statusCode).toBe(200);
    expect(bootOf(response.body)).toMatchObject({
      hasSessionCookie: true,
      shell: null,
    });
  });

  test("the root forwards to the chat and keeps the query", async () => {
    await start();

    const response = await app.inject({ method: "GET", url: "/?agent=a1" });

    expect(response.statusCode).toBe(307);
    expect(response.headers.location).toBe("/chat?agent=a1");
  });

  test("a parameter with a fixed set of values is not found outside it", async () => {
    await start();

    const known = await app.inject({ method: "GET", url: "/auth/sign-in" });
    const unknown = await app.inject({ method: "GET", url: "/auth/anything" });

    expect(known.statusCode).toBe(200);
    expect(unknown.statusCode).toBe(404);
    expect(unknown.headers["content-type"]).toBe("text/html; charset=utf-8");
  });

  test("an address that moved redirects to the new one", async () => {
    await start();

    const response = await app.inject({
      method: "GET",
      url: "/agents/skills/s1?tab=files",
    });

    expect(response.statusCode).toBe(308);
    expect(response.headers.location).toBe("/skills/s1?tab=files");
  });

  test.each([
    ["/api/pages", "lies in a backend namespace"],
    ["/v1/:id", "lies in a backend namespace"],
    ["/files/*", "is a wildcard"],
  ])("a build with the page %s does not start", async (page) => {
    const frontend = builtFrontend(writeBuild([...PAGES, page]));

    await expect(start(frontend)).rejects.toThrow(
      /is a wildcard or lies in a backend namespace/,
    );
  });
});

describe("URLs that are not pages", () => {
  test("an unknown URL that is not opened as a page gets the static not-found page", async () => {
    await start();

    const response = await app.inject({
      method: "GET",
      url: "/no-such-page",
      headers: { accept: "application/json" },
    });

    expect(response.statusCode).toBe(404);
    expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toContain("Page Not Found");
    expect(response.body).not.toContain(DOCUMENT_BOOT_GLOBAL);
  });

  test.each([
    { "sec-fetch-dest": "document" },
    { accept: "text/html,application/xhtml+xml" },
  ])(
    "a browser opening an unknown URL gets the app, as not found (%j)",
    async (headers) => {
      await start();

      const response = await app.inject({
        method: "GET",
        url: "/no-such-page?x=1",
        headers,
      });

      expect(response.statusCode).toBe(404);
      expect(response.headers["cache-control"]).toBe("private, no-store");
      expect(response.body).toContain("/assets/app-abc12345.js");
      expect(bootOf(response.body)).toMatchObject({ shell: null });
    },
  );

  test.each([
    ["/assets/app-gone1234.js", { "sec-fetch-dest": "script", accept: "*/*" }],
    ["/assets/app-gone1234.js", { accept: "text/html" }],
    ["/no-such-page", { "sec-fetch-dest": "image", accept: "text/html" }],
  ])("a missing file never gets the app (%s, %j)", async (url, headers) => {
    await start();

    const response = await app.inject({ method: "GET", url, headers });

    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain(DOCUMENT_BOOT_GLOBAL);
  });

  test("an API route still needs a session, however the request looks", async () => {
    await start();

    const response = await app.inject({
      method: "GET",
      url: "/api/private",
      headers: {
        accept: "text/html",
        "sec-fetch-dest": "document",
        "sec-fetch-mode": "navigate",
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.body).not.toContain("secret");
  });

  test.each([
    "/api/no-such-route",
    "/v1/no-such-route",
    "/v2/no-such-route",
    "/.well-known/no-such-route",
    "/api%2Fno-such-route",
    "/%61pi/no-such-route",
    "/api/%E0%A4%A",
  ])(
    "an unknown URL in a backend namespace (%s) never gets a page",
    async (url) => {
      await start();

      const response = await app.inject({ method: "GET", url });

      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(response.headers["content-type"]).toContain("application/json");
    },
  );

  test("a write to an unknown URL is refused as an API call", async () => {
    await start();

    const response = await app.inject({ method: "POST", url: "/no-such-page" });

    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(response.headers["content-type"]).toContain("application/json");
  });
});

describe("built files", () => {
  test("a content-hashed file is served to anyone and cached for good", async () => {
    await start();

    const response = await app.inject({
      method: "GET",
      url: "/assets/app-abc12345.js",
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("app();");
    expect(response.headers["cache-control"]).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
  });

  test("a browser that accepts Brotli gets the build's compressed copy", async () => {
    await start();

    const response = await app.inject({
      method: "GET",
      url: "/assets/app-abc12345.js",
      headers: { "accept-encoding": "gzip, br" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-encoding"]).toBe("br");
    expect(response.headers["content-type"]).toContain("javascript");
    expect(response.headers["cache-control"]).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(zlib.brotliDecompressSync(response.rawPayload).toString()).toBe(
      "app();",
    );
  });

  test("a file the build left no compressed copy of is sent as it is", async () => {
    await start();

    const response = await app.inject({
      method: "GET",
      url: "/logo.svg",
      headers: { "accept-encoding": "gzip, br" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.body).toBe("<svg/>");
  });

  test("a public file is cached for a while", async () => {
    await start();

    const response = await app.inject({ method: "GET", url: "/logo.svg" });

    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("public, max-age=3600");
  });

  test.each([
    "/assets/app-abc12345.js.map",
    "/assets/app-abc12345.js.br",
    "/index.html",
    "/routes.json",
    "/assets/../routes.json",
    "/assets/%2e%2e/index.html",
  ])("%s is not served", async (url) => {
    await start();

    const response = await app.inject({ method: "GET", url });

    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain("archestra-document-head");
    expect(response.body).not.toContain('"pages"');
  });

  test("a folder without a build does not start", () => {
    expect(() => builtFrontend(path.join(dir, "missing"))).toThrow(
      /No frontend build in/,
    );
  });

  test("an index.html the backend cannot fill fails the start, not each page", () => {
    const dist = writeBuild();
    fs.writeFileSync(
      path.join(dist, "index.html"),
      "<!doctype html><html><head></head><body></body></html>",
    );

    expect(() => builtFrontend(dist)).toThrow(
      /is not a frontend build this server can serve/,
    );
  });
});

describe("the favicon", () => {
  test("a deployment without its own icon is sent to the default one", async () => {
    await start();

    const response = await app.inject({ method: "GET", url: "/favicon.ico" });

    expect(response.statusCode).toBe(307);
    expect(response.headers.location).toBe("/default-favicon.ico");
    expect(response.headers["cache-control"]).toBe("no-store, max-age=0");
  });
});

describe("with the frontend's dev server", () => {
  let devServer: Server;
  let devServerUrl: string;
  const requests: string[] = [];
  const seenHeaders: string[][] = [];

  beforeEach(async () => {
    requests.length = 0;
    seenHeaders.length = 0;
    devServer = createServer((request, response) => {
      requests.push(`${request.method} ${request.url} ${request.headers.host}`);
      if (request.url === "/index.html") {
        response.setHeader("content-type", "text/html");
        response.end(INDEX_HTML.replace("<head>", "<head><!--dev-->"));
      } else if (request.url?.startsWith("/src/main.tsx")) {
        response.setHeader("content-type", "text/javascript");
        response.end("main();");
      } else {
        response.statusCode = 404;
        response.end("not here");
      }
    });
    await new Promise<void>((resolve) =>
      devServer.listen(0, "127.0.0.1", resolve),
    );
    devServerUrl = `http://127.0.0.1:${(devServer.address() as AddressInfo).port}`;
    fs.mkdirSync(path.join(dir, "src/app/chat"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src/app/chat/page.tsx"), "");
  });

  afterEach(async () => {
    await new Promise((resolve) => devServer.close(resolve));
  });

  const startWithDevServer = () =>
    start(devServerFrontend({ devServerUrl, sourceDir: dir }));

  test("a page's document is the dev server's index.html, filled", async () => {
    await startWithDevServer();

    const response = await app.inject({ method: "GET", url: "/chat" });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("<!--dev-->");
    expect(response.body).toContain('<html lang="en" class="theme-');
    expect(bootOf(response.body).hasSessionCookie).toBe(false);
  });

  test("another site's page at the dev server's address is named as a setting to correct", async () => {
    devServer.removeAllListeners("request");
    devServer.on("request", (_request, response) => {
      response.setHeader("content-type", "text/html");
      response.end(
        "<!doctype html><html><head></head><body>other</body></html>",
      );
    });
    await startWithDevServer();

    const response = await app.inject({ method: "GET", url: "/chat" });

    expect(response.statusCode).toBe(502);
    expect(response.json().error.message).toContain(
      "ARCHESTRA_FRONTEND_DEV_SERVER_URL",
    );
  });

  test("a file the app loads comes from the dev server, asked as itself", async () => {
    await startWithDevServer();

    const response = await app.inject({
      method: "GET",
      url: "/src/main.tsx?v=1",
      headers: { host: "app.example.com" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("main();");
    expect(requests).toEqual([
      `GET /src/main.tsx?v=1 ${new URL(devServerUrl).host}`,
    ]);
  });

  test("the dev server's own answer for a URL it lacks is passed on", async () => {
    await startWithDevServer();

    const response = await app.inject({ method: "GET", url: "/nothing.js" });

    expect(response.statusCode).toBe(404);
    expect(response.body).toBe("not here");
  });

  test("a URL the dev server answers with the app's page is not found", async () => {
    await startWithDevServer();

    const response = await app.inject({ method: "GET", url: "/index.html" });

    expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain("archestra-document-head");
  });

  test("the visitor's credentials are not sent to the dev server", async () => {
    await startWithDevServer();
    devServer.on("request", (request) => {
      seenHeaders.push(Object.keys(request.headers));
    });

    await app.inject({
      method: "GET",
      url: "/src/main.tsx",
      headers: { cookie: "a=b", authorization: "Bearer x" },
    });

    expect(seenHeaders).toHaveLength(1);
    expect(seenHeaders[0]).not.toContain("cookie");
    expect(seenHeaders[0]).not.toContain("authorization");
  });

  test("a URL that names another host is not fetched from it", async () => {
    await startWithDevServer();

    const response = await app.inject({
      method: "GET",
      url: "//other.example/x",
    });

    expect(response.statusCode).toBe(404);
    expect(requests).toEqual([]);
  });

  test("the backend's namespaces never reach the dev server", async () => {
    await startWithDevServer();

    await app.inject({ method: "GET", url: "/api/no-such-route" });
    await app.inject({ method: "POST", url: "/src/main.tsx" });

    expect(requests).toEqual([]);
  });
});
