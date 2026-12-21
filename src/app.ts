import express from "express";
import cors from "cors";
import helmet from "helmet";

const helmetMiddleware =
  (helmet as unknown as { default?: () => express.RequestHandler }).default ??
  (helmet as unknown as () => express.RequestHandler);
import { pinoHttp } from "pino-http";
import { toNodeHandler } from "better-auth/node";
import { env } from "./config/env.js";
import { checkDatabaseHealth } from "./database/mongodb.js";
import { getAuth } from "./modules/auth/auth.js";
import { usersRouter } from "./modules/users/users.routes.js";
import { donationsRouter } from "./modules/donations/donations.routes.js";
import { donorsRouter } from "./modules/donors/donors.routes.js";
import { fundingRouter } from "./modules/funding/funding.routes.js";
import { chatbotRouter } from "./modules/chatbot/chatbot.routes.js";
import { contactRouter } from "./modules/contact/contact.routes.js";
import { notificationsRouter } from "./modules/notifications/notifications.routes.js";
import { drivesRouter } from "./modules/drives/drives.routes.js";
import { reportsRouter } from "./modules/reports/reports.routes.js";
import { apiRateLimiter, authRateLimiter } from "./middlewares/rateLimiter.js";
import { errorHandler } from "./middlewares/errorHandler.js";

export function createApp() {
  const app = express();

  // Required on Vercel / reverse proxies so rate limiting uses the real client IP
  app.set("trust proxy", 1);

  app.use(helmetMiddleware());
  app.use(
    cors({
      origin: env.CLIENT_ORIGIN,
      credentials: true,
      methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization"],
    })
  );

  if (env.NODE_ENV !== "test" && !process.env.VERCEL) {
    app.use(
      pinoHttp({
        redact: {
          paths: [
            "req.headers.authorization",
            "req.headers.cookie",
            "res.headers['set-cookie']",
          ],
          censor: "[redacted]",
        },
      })
    );
  }

  // Root welcome
  app.get("/", (_req, res) => {
    res.json({
      success: true,
      data: {
        name: "HEMORELAY API",
        tagline: "Connecting Donors. Delivering Hope.",
        health: "/api/health",
      },
    });
  });

  // Health check
  app.get("/api/health", async (_req, res) => {
    const health = await checkDatabaseHealth();
    res.status(health.healthy ? 200 : 503).json({
      success: health.healthy,
      data: {
        status: health.healthy ? "ok" : "degraded",
        database: health.healthy ? "connected" : "disconnected",
        timestamp: new Date().toISOString(),
      },
    });
  });

  // Only throttle credential endpoints; JWT/JWKS/session traffic must not share this bucket
  app.use("/api/auth/sign-in", authRateLimiter);
  app.use("/api/auth/sign-up", authRateLimiter);

  // Better Auth handler MUST be mounted before express.json()
  app.all("/api/auth/*splat", toNodeHandler(getAuth()));

  // Stripe webhook requires raw body for signature verification
  app.use("/api/funding/stripe/webhook", express.raw({ type: "application/json" }));

  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ extended: true }));
  app.use("/api", apiRateLimiter);

  // Business API routes
  app.use("/api", usersRouter);
  app.use("/api/donation-requests", donationsRouter);
  app.use("/api", donorsRouter);
  app.use("/api/funding", fundingRouter);
  app.use("/api/chatbot", chatbotRouter);
  app.use("/api/contact", contactRouter);
  app.use("/api", notificationsRouter);
  app.use("/api/blood-drives", drivesRouter);
  app.use("/api", reportsRouter);

  // 404 handler
  app.use((_req, res) => {
    res.status(404).json({
      success: false,
      error: { code: "NOT_FOUND", message: "API route not found" },
    });
  });

  app.use(errorHandler);
  return app;
}
