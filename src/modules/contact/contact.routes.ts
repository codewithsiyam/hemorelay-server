import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { env } from "../../config/env.js";
import { collections } from "../../database/mongodb.js";
import { contactRateLimiter } from "../../middlewares/rateLimiter.js";

const router = Router();

const contactSchema = z
  .object({
    name: z.string().trim().min(2).max(100),
    email: z.string().trim().email(),
    phone: z.string().trim().max(30).optional().default(""),
    message: z.string().trim().min(10, "Message must be at least 10 characters").max(1500),
  })
  .strict();

router.get("/info", (_req: Request, res: Response) => {
  res.json({
    success: true,
    data: {
      phone: env.CONTACT_PHONE,
      email: env.CONTACT_EMAIL,
    },
  });
});

router.post("/", contactRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = contactSchema.parse(req.body);
    const result = await collections.contactMessages().insertOne({
      name: parsed.name,
      email: parsed.email,
      phone: parsed.phone || undefined,
      message: parsed.message,
      status: "new",
      createdAt: new Date(),
    });

    res.status(201).json({
      success: true,
      data: {
        id: result.insertedId.toString(),
        message: "Thank you for contacting PulseBridge BD. We have received your message.",
      },
    });
  } catch (err) {
    next(err);
  }
});

export const contactRouter = router;
