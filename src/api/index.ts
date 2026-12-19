import type { IncomingMessage, ServerResponse } from "node:http";
import { createApp } from "../app.js";
import { connectDatabase } from "../database/mongodb.js";

let app: ReturnType<typeof createApp> | null = null;

/**
 * Vercel serverless entry point for the HEMORELAY Express API.
 *
 * vercel.json rewrites every route to /api/index, so this is the single
 * function that handles all incoming requests. The Express app is created
 * once per cold start and reused across warm invocations; MongoDB connects
 * lazily on the first invocation and is cached thereafter.
 */
export default async function handler(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  try {
    if (!app) {
      await connectDatabase();
      app = createApp();
    }

    // Express apps are Node.js request listeners: (req, res) => void.
    app(req, res);
  } catch (err) {
    console.error("Serverless handler error:", err);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          success: false,
          error: {
            code: "INTERNAL_SERVER_ERROR",
            message: "The server encountered an unexpected error.",
          },
        })
      );
    }
  }
}
