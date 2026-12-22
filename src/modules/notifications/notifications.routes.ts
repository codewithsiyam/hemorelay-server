import { Router, type NextFunction, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { collections } from "../../database/mongodb.js";
import { requireActiveUser, requireAuth, requireRoles } from "../../middlewares/auth.js";
import { badRequest, notFound } from "../../shared/errors/AppError.js";
import { parsePositiveInt } from "../../shared/utils/http.js";

const router = Router();

// GET /api/notifications (current user's notifications + unread count)
router.get(
  "/notifications",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const userId = req.user!.id;
      const col = collections.notifications();
      const [items, unreadCount] = await Promise.all([
        col.find({ userId }).sort({ createdAt: -1 }).limit(25).toArray(),
        col.countDocuments({ userId, readAt: null }),
      ]);

      res.json({
        success: true,
        data: {
          items: items.map((n) => ({
            id: n._id?.toString() ?? "",
            type: n.type,
            title: n.title,
            message: n.message,
            link: n.link ?? null,
            readAt: n.readAt,
            createdAt: n.createdAt,
          })),
          unreadCount,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

// PATCH /api/notifications/read-all
router.patch(
  "/notifications/read-all",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      await collections.notifications().updateMany(
        { userId: req.user!.id, readAt: null },
        { $set: { readAt: new Date() } }
      );
      res.json({ success: true, data: { updated: true } });
    } catch (err) {
      next(err);
    }
  }
);

// PATCH /api/notifications/:id/read
router.patch(
  "/notifications/:id/read",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!ObjectId.isValid(id)) throw badRequest("Invalid notification ID");
      const result = await collections.notifications().updateOne(
        { _id: new ObjectId(id), userId: req.user!.id },
        { $set: { readAt: new Date() } }
      );
      if (result.matchedCount === 0) throw notFound("Notification not found");
      res.json({ success: true, data: { id, read: true } });
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/admin/audit-logs?action=&page=&limit= (Admin-only audit trail)
router.get(
  "/admin/audit-logs",
  requireAuth,
  requireRoles("admin"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const page = parsePositiveInt(req.query.page, 1, 100000);
      const limit = parsePositiveInt(req.query.limit, 15, 50);
      const action = typeof req.query.action === "string" ? req.query.action.trim().slice(0, 80) : "";

      const filter: Record<string, unknown> = {};
      if (action) {
        const escaped = action.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        filter.action = { $regex: escaped, $options: "i" };
      }

      const col = collections.auditLogs();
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
          items: items.map((a) => ({
            id: a._id?.toString() ?? "",
            actorId: a.actorId,
            actorRole: a.actorRole,
            action: a.action,
            targetType: a.targetType,
            targetId: a.targetId,
            changes: a.changes,
            createdAt: a.createdAt,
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

export const notificationsRouter = router;
