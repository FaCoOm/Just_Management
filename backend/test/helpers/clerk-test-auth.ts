import { createSign, generateKeyPairSync } from "node:crypto";
import type { RequestHandler } from "express";

export type ClerkTestFixture = {
  operatorUserId: string;
  jwtKey: string;
  publishableKey: string;
  secretKey: string;
  signToken: (userId?: string, forged?: boolean) => string;
};

export function createClerkTestFixture(operatorUserId = "user_operator"): ClerkTestFixture {
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const forgedKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

  return {
    operatorUserId,
    jwtKey: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
    publishableKey: `pk_test_${Buffer.from("clerk.example.test$").toString("base64")}`,
    secretKey: "sk_test_example",
    signToken(userId = operatorUserId, forged = false): string {
      const now = Math.floor(Date.now() / 1000);
      const input = `${encode({ alg: "RS256", typ: "JWT", cat: "cl_B7d4PD111AAA" })}.${encode({
        sub: userId,
        sid: "sess_test",
        iss: "https://clerk.example.test",
        iat: now,
        nbf: now - 10,
        exp: now + 300,
      })}`;
      const signature = createSign("RSA-SHA256")
        .update(input)
        .sign(forged ? forgedKeys.privateKey : keys.privateKey, "base64url");
      return `${input}.${signature}`;
    },
  };
}

export function createTestClerkOperatorMiddleware(): RequestHandler {
  return (req, res, next) => {
    if (req.get("x-test-clerk-operator") === "true") {
      res.locals.clerkOperator = true;
      res.locals.clerkUserId = "user_test_operator";
    }
    next();
  };
}
