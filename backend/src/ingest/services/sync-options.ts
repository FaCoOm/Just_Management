import type { Prisma } from "@prisma/client";

export interface SyncExecutionOptions {
  client?: Prisma.TransactionClient;
  syncRunId?: string;
  sourceType?: "extension-json" | "json" | "multipart";
}
