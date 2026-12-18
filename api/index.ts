import type { Request, Response } from "express";
import { createApp } from "../src/app.js";
import { connectDatabase } from "../src/database/mongodb.js";

const app = createApp();

export default async function handler(req: Request, res: Response) {
  await connectDatabase();
  return app(req, res);
}
