import fastifyFormbody from "@fastify/formbody";
import Fastify from "fastify";
import { describe, expect, test } from "vitest";

import { registerCrossOriginProtection } from "./cross-origin-protection";

const HOST = "localhost:3000";
const SELF = `http://${HOST}`;
const CONFIGURED_FRONTEND = "http://localhost:5173";
const SAME_SITE_ATTACKER = "http://localhost:8765";
const COOKIE = "archestra.session_token=abc";

const buildApp = async () => {
  const app = Fastify();
  await app.register(fastifyFormbody);
  registerCrossOriginProtection(app, [SELF, CONFIGURED_FRONTEND]);
  app.post("/api/teams", async () => ({ ok: true }));
  app.delete("/api/teams/:id", async () => ({ ok: true }));
  app.get("/api/teams", async () => ({ ok: true }));
  app.post("/api/auth/oauth2/token", async () => ({ ok: true }));
  app.post("/api/auth/sso/saml2/sp/acs/:id", async () => ({ ok: true }));
  return app;
};

type Case = {
  name: string;
  method?: "GET" | "POST" | "DELETE";
  url?: string;
  headers: Record<string, string>;
  status: number;
};

const cases: Case[] = [
  {
    name: "refuses a same-site form post carrying the session cookie",
    headers: {
      cookie: COOKIE,
      origin: SAME_SITE_ATTACKER,
      "sec-fetch-site": "same-site",
    },
    status: 403,
  },
  {
    name: "refuses a cross-origin DELETE carrying the session cookie",
    method: "DELETE",
    url: "/api/teams/1",
    headers: {
      cookie: COOKIE,
      origin: SAME_SITE_ATTACKER,
      "sec-fetch-site": "same-site",
    },
    status: 403,
  },
  {
    name: "refuses a foreign Origin from a browser without Sec-Fetch-Site",
    headers: { cookie: COOKIE, origin: SAME_SITE_ATTACKER },
    status: 403,
  },
  {
    name: "refuses Origin: null (sandboxed iframe, data: URL)",
    headers: { cookie: COOKIE, origin: "null", "sec-fetch-site": "cross-site" },
    status: 403,
  },
  {
    name: "allows the app's own same-origin requests",
    headers: { cookie: COOKIE, origin: SELF, "sec-fetch-site": "same-origin" },
    status: 200,
  },
  {
    name: "allows same-origin requests on a hostname the config does not list",
    headers: {
      cookie: COOKIE,
      host: "10.0.0.5:3000",
      origin: "http://10.0.0.5:3000",
      "sec-fetch-site": "same-origin",
    },
    status: 200,
  },
  {
    name: "allows a configured frontend on another origin",
    headers: {
      cookie: COOKIE,
      origin: CONFIGURED_FRONTEND,
      "sec-fetch-site": "same-site",
    },
    status: 200,
  },
  {
    name: "allows Origin matching Host when Sec-Fetch-Site is absent",
    headers: {
      cookie: COOKIE,
      host: "archestra.internal",
      origin: "https://archestra.internal",
    },
    status: 200,
  },
  {
    name: "allows non-browser clients that send cookies without Origin",
    headers: { cookie: COOKIE },
    status: 200,
  },
  {
    name: "allows requests without cookies (API keys)",
    headers: {
      authorization: "Bearer key",
      origin: SAME_SITE_ATTACKER,
      "sec-fetch-site": "cross-site",
    },
    status: 200,
  },
  {
    name: "allows safe methods",
    method: "GET",
    headers: {
      cookie: COOKIE,
      origin: SAME_SITE_ATTACKER,
      "sec-fetch-site": "same-site",
    },
    status: 200,
  },
  {
    name: "allows the public OAuth token endpoint from any origin",
    url: "/api/auth/oauth2/token",
    headers: {
      cookie: COOKIE,
      origin: SAME_SITE_ATTACKER,
      "sec-fetch-site": "cross-site",
    },
    status: 200,
  },
  {
    name: "allows the SAML assertion post from the identity provider",
    url: "/api/auth/sso/saml2/sp/acs/okta",
    headers: { cookie: COOKIE, origin: "null", "sec-fetch-site": "cross-site" },
    status: 200,
  },
];

describe("registerCrossOriginProtection", () => {
  test.each(cases)("$name", async ({ method, url, headers, status }) => {
    const app = await buildApp();
    const response = await app.inject({
      method: method ?? "POST",
      url: url ?? "/api/teams",
      headers: {
        host: HOST,
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      payload: method === "GET" ? undefined : "name=team",
    });
    expect(response.statusCode, response.body).toBe(status);
    if (status === 403) {
      expect(response.json().error.type).toBe("api_authorization_error");
    }
  });
});
