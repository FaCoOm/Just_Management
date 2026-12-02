import { randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { PrismaClient } from "@prisma/client";

function docker(...args: string[]): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function waitForPostgres(container: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const logs = spawn("docker", ["logs", "--follow", container], { stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    const timeout = setTimeout(() => finish(new Error("Timed out waiting for disposable PostgreSQL")), 60000);
    function finish(error?: Error) {
      clearTimeout(timeout);
      logs.kill();
      error ? reject(error) : resolve();
    }
    const observe = (chunk: Buffer) => {
      text += chunk.toString();
      // The image starts a temporary server for initialization first.
      if ((text.match(/database system is ready to accept connections/g) ?? []).length >= 2) finish();
    };
    logs.stdout.on("data", observe);
    logs.stderr.on("data", observe);
    logs.on("error", finish);
    logs.on("exit", (code) => { if (code !== null && code !== 0) finish(new Error(`docker logs exited ${code}`)); });
  });
}

type Dependencies = {
  docker: typeof docker;
  wait: typeof waitForPostgres;
  probe: (url: string, marker: string) => Promise<void>;
  migrate: () => void;
  platform: NodeJS.Platform;
};

const defaults: Dependencies = {
  docker, wait: waitForPostgres, platform: process.platform,
  async probe(url, marker) {
    const probe = new PrismaClient({ datasourceUrl: url });
    try {
      const rows = await probe.$queryRaw<Array<{ marker: string }>>`SELECT marker FROM verification_endpoint_identity`;
      if (rows.length !== 1 || rows[0].marker !== marker) throw new Error("Published PostgreSQL endpoint is not the owned container");
    } finally { await probe.$disconnect(); }
  },
  migrate() {
    const prismaCli = createRequire(import.meta.url).resolve("prisma/build/index.js");
    execFileSync(process.execPath, [prismaCli, "migrate", "deploy"], { stdio: "inherit", env: process.env });
  },
};

export async function runDisposableVerification(run: (writes: boolean) => Promise<void>, dependencies: Dependencies = defaults): Promise<void> {
  const { docker, wait, probe, migrate, platform } = dependencies;
  const suffix = randomBytes(12).toString("hex");
  const name = `ingest-verify-${suffix}`;
  const password = randomBytes(24).toString("hex");
  const marker = randomBytes(32).toString("hex");
  let volumeCreated = false;
  let containerCreated = false;
  const originalUrl = process.env.DATABASE_URL;
  const originalShadowUrl = process.env.SHADOW_DATABASE_URL;
  const credentials = ["ONE_CONNECTION_KEY", "ONE_SECRET_KEY", "GOOGLE_SHEETS_SPREADSHEET_ID"] as const;
  const originalCredentials = credentials.map((key) => process.env[key]);
  let failure: unknown;
  try {
    if (process.env.DOCKER_HOST || process.env.DOCKER_CONTEXT || process.env.DOCKER_TLS_VERIFY || process.env.DOCKER_CERT_PATH) throw new Error("Docker endpoint overrides are not permitted");
    const host = JSON.parse(docker("context", "inspect", "--format", "{{json .Endpoints.docker.Host}}")) as string;
    if (platform !== "win32" || host !== "npipe:////./pipe/dockerDesktopLinuxEngine") throw new Error("Disposable verification requires the local Docker Desktop Linux engine");
    if (docker("volume", "ls", "-q", "--filter", `name=^${name}$`)) throw new Error("Disposable volume name collision");
    docker("volume", "create", "--label", `ingest-verification-owner=${suffix}`, name);
    volumeCreated = true;
    docker("create", "--name", name, "--label", `ingest-verification-owner=${suffix}`, "-e", `POSTGRES_PASSWORD=${password}`, "-e", "POSTGRES_DB=ingest_verify", "-p", "127.0.0.1::5432", "-v", `${name}:/var/lib/postgresql/data`, "postgres:16-alpine");
    containerCreated = true;
    docker("start", name);
    await wait(name);
    const port = docker("port", name, "5432/tcp").match(/^127\.0\.0\.1:(\d+)$/)?.[1];
    if (!port) throw new Error("Docker did not publish PostgreSQL on loopback");
    const count = docker("exec", name, "psql", "-U", "postgres", "-d", "ingest_verify", "-Atc", "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'");
    if (count !== "0") throw new Error("Disposable database was not empty");
    console.log("Disposable database verified empty (0 public tables).");
    process.env.DATABASE_URL = `postgresql://postgres:${password}@127.0.0.1:${port}/ingest_verify?schema=public`;
    delete process.env.SHADOW_DATABASE_URL;
    for (const key of credentials) process.env[key] = "";
    docker("exec", name, "psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "ingest_verify", "-c", `CREATE TABLE verification_endpoint_identity (marker text NOT NULL); INSERT INTO verification_endpoint_identity VALUES ('${marker}')`);
    await probe(process.env.DATABASE_URL, marker);
    docker("exec", name, "psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "ingest_verify", "-c", "DROP TABLE verification_endpoint_identity");
    migrate();
    docker("exec", name, "psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "ingest_verify", "-c", "INSERT INTO properties (id, slug, name) VALUES (gen_random_uuid(), 'mh', 'Fixture MH'), (gen_random_uuid(), 'tc', 'Fixture TC'), (gen_random_uuid(), 'cc', 'Fixture CC'); INSERT INTO rooms (id, property_id, room_number) SELECT gen_random_uuid(), id, CASE slug WHEN 'mh' THEN '05' WHEN 'tc' THEN 'C 8.05' ELSE '303' END FROM properties WHERE slug IN ('mh','tc','cc');");
    await run(true);
  } catch (error) { failure = error; } finally {
    if (originalUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = originalUrl;
    if (originalShadowUrl === undefined) delete process.env.SHADOW_DATABASE_URL; else process.env.SHADOW_DATABASE_URL = originalShadowUrl;
    credentials.forEach((key, index) => { const value = originalCredentials[index]; if (value === undefined) delete process.env[key]; else process.env[key] = value; });
    const cleanupErrors: unknown[] = [];
    try {
      if (containerCreated) { if (docker("inspect", "--format", "{{index .Config.Labels \"ingest-verification-owner\"}}", name) !== suffix) throw new Error("Container ownership changed; refusing cleanup"); docker("rm", "-f", name); console.log(`Removed disposable container ${name}`); }
    } catch (error) { cleanupErrors.push(error); }
    try {
      if (volumeCreated) { if (docker("volume", "inspect", "--format", "{{index .Labels \"ingest-verification-owner\"}}", name) !== suffix) throw new Error("Volume ownership changed; refusing cleanup"); docker("volume", "rm", name); console.log(`Removed disposable volume ${name}`); }
    } catch (error) { cleanupErrors.push(error); }
    if (cleanupErrors.length) throw new AggregateError(failure ? [failure, ...cleanupErrors] : cleanupErrors, "Disposable verification cleanup failed");
  }
  if (failure) throw failure;
}
