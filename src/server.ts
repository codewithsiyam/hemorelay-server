import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { closeDatabase, connectDatabase } from "./database/mongodb.js";

async function start() {
  try {
    await connectDatabase();
    const app = createApp();
    const server = app.listen(env.PORT, () => {
      console.log(`PulseBridge BD API listening on http://localhost:${env.PORT}`);
    });

    const shutdown = async () => {
      server.close(async () => {
        await closeDatabase();
        process.exit(0);
      });
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  } catch (err) {
    console.error("Failed to start server:", err);
    process.exit(1);
  }
}

start();
