import { betterAuth } from "better-auth";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { jwt } from "better-auth/plugins";
import { env } from "../../config/env.js";
import { getDb } from "../../database/mongodb.js";

export function createAuth() {
  const db = getDb();
  return betterAuth({
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    trustedOrigins: [env.CLIENT_ORIGIN, env.API_PUBLIC_URL],
    database: mongodbAdapter(db),
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
      autoSignIn: true,
    },
    user: {
      additionalFields: {
        role: {
          type: "string",
          required: false,
          defaultValue: "donor",
          input: false, // Never allow client to set role during public signup
        },
        status: {
          type: "string",
          required: false,
          defaultValue: "active",
          input: false, // Never allow client to set status during public signup
        },
        avatar: {
          type: "string",
          required: false,
          defaultValue: "",
          input: true,
        },
        bloodGroup: {
          type: "string",
          required: true,
          defaultValue: "O+",
          input: true,
        },
        district: {
          type: "string",
          required: true,
          defaultValue: "Dhaka",
          input: true,
        },
        upazila: {
          type: "string",
          required: true,
          defaultValue: "Savar",
          input: true,
        },
        isAvailable: {
          type: "boolean",
          required: false,
          defaultValue: true,
          input: true,
        },
      },
    },
    plugins: [
      jwt({
        jwks: {
          keyPairConfig: {
            alg: "EdDSA",
            crv: "Ed25519",
          },
        },
        jwt: {
          issuer: env.BETTER_AUTH_URL,
          audience: env.CLIENT_ORIGIN,
          expirationTime: "1h",
        },
      }),
    ],
    advanced: {
      useSecureCookies: env.NODE_ENV === "production",
      defaultCookieAttributes: {
        sameSite: env.NODE_ENV === "production" ? "none" : "lax",
        secure: env.NODE_ENV === "production",
      },
    },
  });
}

let authInstance: ReturnType<typeof createAuth> | null = null;

export function getAuth() {
  if (!authInstance) {
    authInstance = createAuth();
  }
  return authInstance;
}
