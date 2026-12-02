import type { ChildProcess } from "node:child_process";

export function abortOnChildExit(server: ChildProcess): AbortController {
  const controller = new AbortController();
  server.once("exit", () => controller.abort(new Error("Verification server exited")));
  server.once("error", (error) => controller.abort(error));
  return controller;
}

export async function shutdownChild(server: ChildProcess, disconnect: () => Promise<void>): Promise<void> {
  const errors: unknown[] = [];
  try { await disconnect(); } catch (error) { errors.push(error); }
  if (server.exitCode === null && server.signalCode === null) {
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Verification server did not exit")), 10000);
        server.once("exit", () => { clearTimeout(timeout); resolve(); });
        if (!server.kill()) { clearTimeout(timeout); reject(new Error("Could not terminate verification server")); }
      });
    } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Verification shutdown failed");
}

export function waitForOwnedServer(server: ChildProcess, timeoutMs = 15000): Promise<number> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error("Verification server startup timed out")), timeoutMs);
    const onError = (error: Error) => finish(error);
    const onExit = (code: number | null) => finish(new Error(`Verification server exited before readiness: ${code}`));
    const onMessage = (message: unknown) => {
      if (message && typeof message === "object" && "type" in message && message.type === "verification-listening" && "address" in message && message.address === "127.0.0.1" && "port" in message && Number.isInteger(message.port) && typeof message.port === "number" && message.port > 0 && message.port <= 65535) finish(undefined, message.port);
    };
    function finish(error?: Error, port?: number) {
      clearTimeout(timeout);
      server.off("error", onError); server.off("exit", onExit); server.off("message", onMessage);
      if (error) reject(error); else resolve(port!);
    }
    server.on("error", onError); server.on("exit", onExit); server.on("message", onMessage);
  });
}
