import { betterAuth } from "better-auth";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { jwt } from "better-auth/plugins";
import { env } from "../../config/env.js";
import { getDb } from "../../database/mongodb.js";
import {
  assertValidAuthProfileFields,
  syncAvatarFields,
  type ExistingAuthProfile,
} from "./profile-validation.js";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Sends the password-reset email through Resend when RESEND_API_KEY is configured.
 * In development without a key, the reset link is written to the server log so the
 * flow can still be tested locally. Production never logs reset links.
 */
async function sendPasswordResetEmail(data: {
  user: { email?: string | null; name?: string | null };
  url: string;
  token: string;
}): Promise<void> {
  const to = data.user.email;
  if (!to) return;
  const name = data.user.name?.trim() || "there";
  const subject = "Reset your HEMORELAY password";
  const text = [
    `Hi ${name},`,
    "",
    "We received a request to reset your HEMORELAY password.",
    "Open the link below to choose a new password. The link is valid for 1 hour:",
    "",
    data.url,
    "",
    "If you did not request this, you can safely ignore this email — your password will not change.",
    "",
    "HEMORELAY · Blood Donation Network",
  ].join("\n");

  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) {
    if (env.NODE_ENV !== "production") {
      console.info(`[dev-email] Password reset link for ${to}: ${data.url}`);
      return;
    }
    throw new Error("Email delivery is not configured (RESEND_API_KEY is missing)");
  }

  const html = `
    <div style="font-family:Segoe UI,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;background:#f8fafc;border-radius:16px">
      <div style="background:#172B4D;color:#ffffff;border-radius:12px;padding:20px 24px">
        <p style="margin:0;font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#fecdd3">HEMORELAY</p>
        <h1 style="margin:8px 0 0;font-size:22px">Reset your password</h1>
      </div>
      <p style="color:#334155;font-size:15px;line-height:1.6">Hi ${escapeHtml(name)},</p>
      <p style="color:#334155;font-size:15px;line-height:1.6">
        We received a request to reset your HEMORELAY password. Click the button below to choose a new
        password. This link is valid for 1 hour and can be used only once.
      </p>
      <p style="text-align:center;margin:28px 0">
        <a href="${escapeHtml(data.url)}" style="display:inline-block;background:#D7193F;color:#ffffff;text-decoration:none;font-weight:700;padding:13px 26px;border-radius:10px">
          Choose a new password
        </a>
      </p>
      <p style="color:#64748b;font-size:12px;line-height:1.6;word-break:break-all">
        If the button does not work, copy this link into your browser:<br />${escapeHtml(data.url)}
      </p>
      <p style="color:#64748b;font-size:12px;line-height:1.6">
        If you did not request a password reset, you can safely ignore this email — your password will not change.
      </p>
    </div>`;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: env.EMAIL_FROM || "HEMORELAY <onboarding@resend.dev>",
      to: [to],
      subject,
      text,
      html,
    }),
  });
  if (!res.ok) {
    throw new Error(`Resend email request failed with status ${res.status}`);
  }
}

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
      resetPasswordTokenExpiresIn: 60 * 60,
      sendResetPassword: sendPasswordResetEmail,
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
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            assertValidAuthProfileFields(user);
            return { data: syncAvatarFields(user) };
          },
        },
        update: {
          before: async (data, context) => {
            const sessionUser = (
              context as
                | {
                    context?: {
                      session?: { user?: ExistingAuthProfile & { id?: string } } | null;
                    };
                  }
                | null
            )?.context?.session?.user;
            assertValidAuthProfileFields(data, sessionUser);
            return { data: syncAvatarFields(data) };
          },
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
