import { fork, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { afterEach, expect, it } from "vitest";
import { shutdownChild, waitForOwnedServer } from "../scripts/verify-ingestion-server.js";

let child: ChildProcess | undefined;

afterEach(async () => {
  if (child) await shutdownChild(child, async () => {});
  child = undefined;
});

it("fails closed at the actual production app boundary when activation is absent", async () => {
  const require = createRequire(import.meta.url);
  child = fork(require.resolve("tsx/cli"), ["src/index.ts"], {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      NODE_ENV: "production",
      INGEST_VERIFICATION_ISOLATED: "true",
      DATABASE_URL: "postgresql://mock:mock@127.0.0.1:1/mock?connect_timeout=1",
      PORT: "0",
      CLERK_AUTH_ENABLED: "",
      CLERK_SECRET_KEY: "sk_test_example",
      CLERK_PUBLISHABLE_KEY: "pk_test_example",
      CLERK_OPERATOR_USER_ID: "user_operator",
    },
  });
  const port = await waitForOwnedServer(child);
  const base = `http://127.0.0.1:${port}`;
  expect((await fetch(`${base}/api/rooms`)).status).toBe(503);
  expect((await fetch(`${base}/api/one/auth-token`, { method: "POST" })).status).toBe(401);
  expect((await fetch(`${base}/api/one/webhook`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status).toBe(401);
});
