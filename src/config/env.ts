import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.preprocess(
    (v) => (v === "" || v === undefined ? 5000 : v),
    z.coerce.number().int().positive().default(5000)
  ),
  CLIENT_ORIGIN: z.string().url().default("http://localhost:3000"),
  API_PUBLIC_URL: z.string().url().default("http://localhost:5000"),
  BETTER_AUTH_URL: z.string().url().default("http://localhost:5000"),
  BETTER_AUTH_SECRET: z
    .string()
    .min(16, "BETTER_AUTH_SECRET must be at least 16 characters")
    .default("dev_hemorelay_secret_key_change_in_production_32chars"),
  MONGODB_URI: z.string().min(1).default("mongodb://127.0.0.1:27017"),
  MONGODB_DB_NAME: z.string().min(1).default("hemorelay"),
  IMGBB_API_KEY: z.string().optional().default(""),
  AI_PROVIDER: z.enum(["none", "gemini", "openai"]).default("none"),
  GEMINI_API_KEY: z.string().optional().default(""),
  OPENAI_API_KEY: z.string().optional().default(""),
  // Transactional email (password reset). When empty in development the reset link is logged instead.
  RESEND_API_KEY: z.string().optional().default(""),
  EMAIL_FROM: z.string().trim().optional().default(""),
  PAYMENT_PROVIDER: z.enum(["stripe"]).default("stripe"),
  STRIPE_SECRET_KEY: z.string().optional().default(""),
  STRIPE_WEBHOOK_SECRET: z.string().optional().default(""),
  CONTACT_PHONE: z.string().trim().default(""),
  CONTACT_EMAIL: z.union([z.string().trim().email(), z.literal("")]).default(""),
  DONATION_COOLDOWN_DAYS: z.coerce.number().int().positive().default(120),
});

export type Env = z.infer<typeof envSchema>;

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid environment configuration:", parsed.error.flatten().fieldErrors);
  throw new Error("Environment validation failed");
}

if (parsed.data.NODE_ENV === "production") {
  if (
    parsed.data.BETTER_AUTH_SECRET.startsWith("dev_") ||
    parsed.data.BETTER_AUTH_SECRET.length < 32
  ) {
    throw new Error("Production BETTER_AUTH_SECRET must be at least 32 characters and not a dev default");
  }
}

export const env: Env = parsed.data;
