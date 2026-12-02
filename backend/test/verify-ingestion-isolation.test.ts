import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { abortOnChildExit, shutdownChild, waitForOwnedServer } from "../scripts/verify-ingestion-server";
import { runDisposableVerification } from "../scripts/verify-ingestion-disposable";

function child() {
  const emitter = new EventEmitter() as ChildProcess;
  Object.assign(emitter, { exitCode: null, signalCode: null, kill: vi.fn(() => { queueMicrotask(() => emitter.emit("exit", 0)); return true; }) });
  return emitter;
}

describe("verification child isolation", () => {
  it("uses only the IPC-assigned port, ignoring an occupied configured port", async () => {
    const server = child();
    const ready = waitForOwnedServer(server);
    server.emit("message", { type: "verification-listening", port: 45000, address: "127.0.0.1" });
    expect(await ready).toBe(45000);
  });
  it("rejects child exit before readiness", async () => {
    const server = child();
    const ready = waitForOwnedServer(server);
    server.emit("exit", 1);
    await expect(ready).rejects.toThrow("exited before readiness");
  });
  it("rejects a non-loopback readiness report and then a child exit", async () => {
    const server = child();
    const ready = waitForOwnedServer(server);
    server.emit("message", { type: "verification-listening", port: 45000, address: "0.0.0.0" });
    server.emit("exit", 1);
    await expect(ready).rejects.toThrow("exited before readiness");
  });
  it("aborts in-flight requests on exit", () => {
    const server = child();
    const controller = abortOnChildExit(server);
    server.emit("exit", 1);
    expect(controller.signal.aborted).toBe(true);
  });
  it("kills and awaits the child even when disconnect fails", async () => {
    const server = child();
    await expect(shutdownChild(server, async () => { throw new Error("disconnect failed"); })).rejects.toThrow("Verification shutdown failed");
    expect(server.kill).toHaveBeenCalledOnce();
  });
});

describe("disposable Docker orchestration", () => {
  function fake(options: { remote?: boolean; mismatch?: boolean; cleanupFailure?: boolean } = {}) {
    let owner = "";
    const docker = vi.fn((...args: string[]) => {
      if (args[0] === "context") return JSON.stringify(options.remote ? "tcp://remote:2375" : "npipe:////./pipe/dockerDesktopLinuxEngine");
      if (args[0] === "volume" && args[1] === "ls") return "";
      if (args[0] === "volume" && args[1] === "create") { owner = args[3].split("=")[1]; return "volume"; }
      if (args[0] === "port") return "127.0.0.1:45678";
      if (args[0] === "exec" && args.includes("-Atc")) return "0";
      if (args[0] === "inspect" || (args[0] === "volume" && args[1] === "inspect")) return owner;
      if (args[0] === "rm" && options.cleanupFailure) throw new Error("container removal failed");
      return "ok";
    });
    const probe = vi.fn(async () => { if (options.mismatch) throw new Error("Published PostgreSQL endpoint is not the owned container"); });
    const migrate = vi.fn();
    const wait = vi.fn(async () => {});
    const run = vi.fn(async () => {});
    return { docker, probe, migrate, wait, run, platform: "win32" as const };
  }
  it("rejects a remote Docker context before creating anything", async () => {
    const f = fake({ remote: true });
    await expect(runDisposableVerification(f.run, f)).rejects.toThrow("local Docker Desktop");
    expect(f.docker).toHaveBeenCalledTimes(1);
    expect(f.probe).not.toHaveBeenCalled();
  });
  it("rejects endpoint marker mismatch before migration and removes owned resources", async () => {
    const f = fake({ mismatch: true });
    await expect(runDisposableVerification(f.run, f)).rejects.toThrow("not the owned container");
    expect(f.migrate).not.toHaveBeenCalled(); expect(f.run).not.toHaveBeenCalled();
    expect(f.docker.mock.calls.some(args => args[0] === "rm")).toBe(true);
    expect(f.docker.mock.calls.some(args => args[0] === "volume" && args[1] === "rm")).toBe(true);
  });
  it("attempts volume cleanup when container cleanup fails", async () => {
    const f = fake({ cleanupFailure: true });
    await expect(runDisposableVerification(f.run, f)).rejects.toThrow("Disposable verification cleanup failed");
    expect(f.docker.mock.calls.some(args => args[0] === "volume" && args[1] === "rm")).toBe(true);
  });
});
