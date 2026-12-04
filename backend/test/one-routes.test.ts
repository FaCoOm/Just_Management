import assert from "node:assert/strict";
import express, { type Express } from "express";
import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it } from "vitest";
import { registerOneRoutes } from "../src/routes/one.js";
import { createTestClerkOperatorMiddleware } from "./helpers/clerk-test-auth.js";

interface TestServer {
  baseUrl: string;
  close(): Promise<void>;
}

const operatorHeaders = { "x-test-clerk-operator": "true" };

async function startTestServer(): Promise<TestServer> {
  const app: Express = express();
  app.use(express.json());
  app.use(createTestClerkOperatorMiddleware());
  registerOneRoutes(app, { integration_connections: {} } as never);

  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

describe("POST /api/one/auth-token", () => {
  let ts: TestServer | undefined;

  beforeEach(() => {
    process.env.ONE_SESSION_SECRET = "test-session-secret-with-enough-entropy";
    process.env.ONE_SECRET_KEY = "test-secret";
    process.env.ONE_API_BASE = "https://one.example/v1";
  });

  afterEach(async () => {
    await ts?.close();
    ts = undefined;
    delete process.env.ONE_SESSION_SECRET;
    delete process.env.ONE_SECRET_KEY;
    delete process.env.ONE_API_BASE;
  });

  it("rejects token issuance without an operator session or grant", async () => {
    ts = await startTestServer();

    const res = await fetch(`${ts.baseUrl}/api/one/auth-token`, { method: "POST" });

    assert.equal(res.status, 401);
  });

  it("rejects legacy operator session cookies", async () => {
    ts = await startTestServer();

    const res = await fetch(`${ts.baseUrl}/api/one/auth-token`, {
      method: "POST",
      headers: { Cookie: "one_operator_session=forged" },
    });

    assert.equal(res.status, 401);
  });

  it("returns 404 for removed legacy POST/DELETE /api/one/operator-session routes", async () => {
    ts = await startTestServer();

    const postRes = await fetch(`${ts.baseUrl}/api/one/operator-session`, {
      method: "POST",
      headers: { ...operatorHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ password: "any" }),
    });
    const deleteRes = await fetch(`${ts.baseUrl}/api/one/operator-session`, {
      method: "DELETE",
      headers: operatorHeaders,
    });

    assert.equal(postRes.status, 404);
    assert.equal(deleteRes.status, 404);
  });

  it("forwards widget pagination to WithOne using a Clerk-minted grant", async () => {
    const originalFetch = globalThis.fetch;
    try {
      let requestedUrl = "";

      globalThis.fetch = async (url, init) => {
        requestedUrl = url.toString();
        if (!requestedUrl.startsWith("https://one.example/")) {
          return originalFetch(url, init);
        }
        return new Response(JSON.stringify({ rows: [], total: 0, pages: 0, page: 3, requestId: "req-3" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      ts = await startTestServer();
      const grantRes = await fetch(`${ts.baseUrl}/api/one/auth-grant`, {
        method: "POST",
        headers: operatorHeaders,
      });
      assert.equal(grantRes.status, 200);
      const { grant } = (await grantRes.json()) as { grant: string };

      const res = await fetch(`${ts.baseUrl}/api/one/auth-token?page=3&limit=25`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-one-grant": grant },
        body: "{}",
      });

      assert.equal(res.status, 200);
      assert.equal(requestedUrl, "https://one.example/v1/authkit/token?page=3&limit=25");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("POST /api/one/auth-grant", () => {
  let ts: TestServer | undefined;

  beforeEach(() => {
    process.env.ONE_SESSION_SECRET = "test-session-secret-with-enough-entropy";
    process.env.ONE_SECRET_KEY = "test-secret";
    process.env.ONE_API_BASE = "https://one.example/v1";
    process.env.ONE_AUTHKIT_DEFAULT_IDENTITY_TYPE = "user";
  });

  afterEach(async () => {
    await ts?.close();
    ts = undefined;
    delete process.env.ONE_SESSION_SECRET;
    delete process.env.ONE_SECRET_KEY;
    delete process.env.ONE_API_BASE;
    delete process.env.ONE_AUTHKIT_DEFAULT_IDENTITY_TYPE;
  });

  it("rejects unauthenticated grant requests", async () => {
    ts = await startTestServer();
    const res = await fetch(`${ts.baseUrl}/api/one/auth-grant`, { method: "POST" });
    assert.equal(res.status, 401);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, "operator session required");
  });

  it("rejects grant requests with a forged operator session cookie", async () => {
    ts = await startTestServer();
    const res = await fetch(`${ts.baseUrl}/api/one/auth-grant`, {
      method: "POST",
      headers: { Cookie: "one_operator_session=forged" },
    });
    assert.equal(res.status, 401);
  });

  it("mints a signed grant that decodes to operator + user identity", async () => {
    ts = await startTestServer();
    const res = await fetch(`${ts.baseUrl}/api/one/auth-grant`, {
      method: "POST",
      headers: operatorHeaders,
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { grant: string; expiresAt: number };
    assert.ok(body.grant.includes("."));
    const decoded = JSON.parse(Buffer.from(body.grant.split(".")[0], "base64url").toString("utf8"));
    assert.equal(decoded.identity, "operator");
    assert.equal(decoded.identityType, "user");
    assert.ok(decoded.exp > Date.now());
  });

  it("round-trips grant + token so AuthKit iframe can authorize independently", async () => {
    const originalFetch = globalThis.fetch;
    try {
      let requestedBody = "";
      globalThis.fetch = async (url, init) => {
        const u = url.toString();
        if (!u.startsWith("https://one.example/")) return originalFetch(url, init);
        requestedBody = String(init?.body);
        return new Response(JSON.stringify({ rows: [], total: 0, pages: 0, page: 1, requestId: "req-grant" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      ts = await startTestServer();
      const grantRes = await fetch(`${ts.baseUrl}/api/one/auth-grant`, {
        method: "POST",
        headers: operatorHeaders,
      });
      const { grant } = (await grantRes.json()) as { grant: string };

      const tokenRes = await fetch(`${ts.baseUrl}/api/one/auth-token`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-one-grant": grant },
        body: JSON.stringify({ identity: "attacker", identityType: "team" }),
      });

      assert.equal(tokenRes.status, 200);
      assert.deepEqual(JSON.parse(requestedBody), { identity: "operator", identityType: "user" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("rejects token issuance without any grant header", async () => {
    ts = await startTestServer();
    const res = await fetch(`${ts.baseUrl}/api/one/auth-token`, {
      method: "POST",
      headers: { ...operatorHeaders, "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 401);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, "auth grant required");
  });

  it("rejects token issuance with a tampered grant", async () => {
    ts = await startTestServer();
    const grantRes = await fetch(`${ts.baseUrl}/api/one/auth-grant`, {
      method: "POST",
      headers: operatorHeaders,
    });
    const { grant } = (await grantRes.json()) as { grant: string };
    const [bodyPart, sigPart] = grant.split(".");
    const tampered = `${bodyPart}.${sigPart.slice(0, -2)}ff`;

    const res = await fetch(`${ts.baseUrl}/api/one/auth-token`, {
      method: "POST",
      headers: { ...operatorHeaders, "Content-Type": "application/json", "x-one-grant": tampered },
      body: "{}",
    });
    assert.equal(res.status, 401);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, "invalid or expired auth grant");
  });
});
