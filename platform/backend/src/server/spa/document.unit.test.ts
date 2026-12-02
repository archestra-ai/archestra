import {
  DOCUMENT_BOOT_GLOBAL,
  type DocumentBoot,
} from "@archestra/shared/document-boot";
import { describe, expect, it } from "vitest";
import { parseFavicon, renderDocument, serializeForScript } from "./document";

const TEMPLATE = `<!doctype html>
<html lang="en">
  <head>
    <!--archestra-document-head-->
  </head>
  <body><div id="root"></div></body>
</html>`;

const PNG_DATA_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/58BAwAI/AL+hc2rNAAAAABJRU5ErkJggg==";

const BOOT: DocumentBoot = {
  env: { enterpriseLicenseActivated: false, fullWhiteLabeling: false },
  hasSessionCookie: false,
  shell: null,
};

function render(overrides: Partial<Parameters<typeof renderDocument>[0]> = {}) {
  return renderDocument({
    template: TEMPLATE,
    appearance: { favicon: null, theme: "caffeine" },
    boot: BOOT,
    fontUrl: () => undefined,
    ...overrides,
  });
}

/** The boot data a browser would read from the rendered document. */
function bootOf(html: string): DocumentBoot {
  const script = new RegExp(
    `<script>window\\["${DOCUMENT_BOOT_GLOBAL}"\\]=(.*?)</script>`,
  ).exec(html);
  if (!script) throw new Error("The document carries no boot script");
  return JSON.parse(script[1]) as DocumentBoot;
}

describe("renderDocument", () => {
  it("puts the organization's theme on the root element", () => {
    expect(render()).toContain('<html lang="en" class="theme-caffeine">');
  });

  it("uses the default theme when the stored one is not a theme", () => {
    const html = render({
      appearance: { favicon: null, theme: '"><script>alert(1)</script>' },
    });

    expect(html).toContain('<html lang="en" class="theme-');
    expect(html).not.toContain("alert(1)");
  });

  it("carries the boot data the app starts from", () => {
    const boot: DocumentBoot = {
      env: {
        apiBaseUrl: "https://api.example.com",
        enterpriseLicenseActivated: true,
        fullWhiteLabeling: false,
      },
      hasSessionCookie: true,
      shell: null,
    };

    expect(bootOf(render({ boot }))).toEqual(boot);
  });

  it("keeps boot data from ending the script element or the line", () => {
    const hostile = `</script><script>alert(1)</script><!-- \u2028\u2029 &amp;`;
    const boot: DocumentBoot = {
      ...BOOT,
      env: { ...BOOT.env, apiBaseUrl: hostile },
    };

    const html = render({ boot });

    expect(html).not.toContain("alert(1)</script>");
    expect(html).not.toContain("\u2028");
    expect(html).not.toContain("\u2029");
    expect(bootOf(html).env.apiBaseUrl).toBe(hostile);
  });

  it("links the default icon when the organization has none", () => {
    expect(render()).toContain(
      'rel="icon" href="/default-favicon.ico" data-favicon-version="default"',
    );
  });

  it("links the organization's icon at a URL that names its content", () => {
    const favicon = parseFavicon(PNG_DATA_URI);

    const html = render({
      appearance: { favicon: PNG_DATA_URI, theme: "caffeine" },
    });

    expect(html).toContain(
      `rel="icon" href="/favicon.ico?v=${favicon?.version}"`,
    );
    expect(html).not.toContain(PNG_DATA_URI);
  });

  it("preloads the theme's font when the build has it", () => {
    const html = render({
      fontUrl: () => '/assets/Font-abc123456.woff2?a="b"',
    });

    expect(html).toContain(
      'rel="preload" as="font" type="font/woff2" href="/assets/Font-abc123456.woff2?a=&quot;b&quot;"',
    );
  });

  it("names the page's code for the browser to fetch at once", () => {
    const html = render({
      preloads: ["/assets/page-abc12345.js", "/assets/page-abc12345.css"],
    });

    expect(html).toContain(
      '<link rel="modulepreload" crossorigin href="/assets/page-abc12345.js">',
    );
    expect(html).toContain(
      '<link rel="preload" as="style" crossorigin href="/assets/page-abc12345.css">',
    );
    // Before the boot data, which can be large.
    expect(html.indexOf("modulepreload")).toBeLessThan(
      html.indexOf(DOCUMENT_BOOT_GLOBAL),
    );
  });

  it("refuses an index.html it cannot fill", () => {
    expect(() => render({ template: "<html><head></head></html>" })).toThrow(
      /lacks the root tag or head placeholder/,
    );
  });
});

describe("parseFavicon", () => {
  it("reads a PNG data URI and versions it by its content", () => {
    const favicon = parseFavicon(PNG_DATA_URI);

    expect(favicon?.bytes.subarray(1, 4).toString()).toBe("PNG");
    expect(favicon?.href).toBe(`/favicon.ico?v=${favicon?.version}`);
    expect(parseFavicon(`${PNG_DATA_URI.slice(0, -4)}AAA=`)?.version).not.toBe(
      favicon?.version,
    );
  });

  it.each([
    null,
    "",
    "https://example.com/icon.png",
    "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
    'data:image/png;base64,AAAA"><script>',
  ])("has no icon for %j", (stored) => {
    expect(parseFavicon(stored)).toBeNull();
  });
});

describe("serializeForScript", () => {
  it("writes JSON a script can hold, with the same value", () => {
    const value = { text: "<a href='x'>&</a>", nested: [1, null, "\u2028"] };

    const serialized = serializeForScript(value);

    expect(serialized).not.toMatch(/[<>&\u2028\u2029]/);
    expect(JSON.parse(serialized)).toEqual(value);
  });
});
