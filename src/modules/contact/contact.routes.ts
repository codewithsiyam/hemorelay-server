import { Router, type NextFunction, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { env } from "../../config/env.js";
import { collections } from "../../database/mongodb.js";
import { contactRateLimiter } from "../../middlewares/rateLimiter.js";
import { requireActiveUser, requireAuth, requireRoles } from "../../middlewares/auth.js";
import { badRequest, notFound } from "../../shared/errors/AppError.js";
import { parsePositiveInt } from "../../shared/utils/http.js";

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
      phone: env.CONTACT_PHONE || null,
      email: env.CONTACT_EMAIL || null,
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
        message: "Thank you for contacting HEMORELAY. We have received your message.",
      },
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/contact/messages (admin inbox)
router.get(
  "/messages",
  requireAuth,
  requireActiveUser,
  requireRoles("admin"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const page = parsePositiveInt(req.query.page, 1, 100000);
      const limit = parsePositiveInt(req.query.limit, 15, 50);
      const status = req.query.status === "reviewed" || req.query.status === "new" ? req.query.status : "";
      const filter: Record<string, unknown> = {};
      if (status) filter.status = status;

      const col = collections.contactMessages();
      const [items, total] = await Promise.all([
        col
          .find(filter)
          .sort({ createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .toArray(),
        col.countDocuments(filter),
      ]);

      res.json({
        success: true,
        data: {
          items: items.map((m) => ({
            id: m._id?.toString() ?? "",
            name: m.name,
            email: m.email,
            phone: m.phone ?? null,
            message: m.message,
            status: m.status,
            createdAt: m.createdAt,
          })),
          pagination: {
            page,
            limit,
            total,
            totalPages: Math.max(1, Math.ceil(total / limit)),
          },
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

// PATCH /api/contact/messages/:id (mark reviewed / new)
router.patch(
  "/messages/:id",
  requireAuth,
  requireActiveUser,
  requireRoles("admin"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!ObjectId.isValid(id)) throw badRequest("Invalid message ID");
      const { status } = z
        .object({ status: z.enum(["new", "reviewed"]) })
        .strict()
        .parse(req.body);

      const result = await collections
        .contactMessages()
        .updateOne({ _id: new ObjectId(id) }, { $set: { status } });
      if (result.matchedCount === 0) throw notFound("Contact message not found");

      res.json({ success: true, data: { id, status } });
    } catch (err) {
      next(err);
    }
  }
);

export const contactRouter = router;
