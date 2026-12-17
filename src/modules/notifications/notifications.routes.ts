import { Router, type NextFunction, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { collections } from "../../database/mongodb.js";
import { requireAuth, requireRoles } from "../../middlewares/auth.js";
import { badRequest } from "../../shared/errors/AppError.js";

const router = Router();

// GET /api/notifications (current user's notifications + unread count)
router.get("/notifications", requireAuth, async (req: Request, res: Response, next: NextFunction) => {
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
          readAt: n.readAt,
          createdAt: n.createdAt,
        })),
        unreadCount,
      },
    });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/notifications/read-all
router.patch("/notifications/read-all", requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    await collections.notifications().updateMany(
      { userId: req.user!.id, readAt: null },
      { $set: { readAt: new Date() } }
    );
    res.json({ success: true, data: { updated: true } });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/notifications/:id/read
router.patch("/notifications/:id/read", requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id);
    if (!ObjectId.isValid(id)) throw badRequest("Invalid notification ID");
    await collections.notifications().updateOne(
      { _id: new ObjectId(id), userId: req.user!.id },
      { $set: { readAt: new Date() } }
    );
    res.json({ success: true, data: { id, read: true } });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/audit-logs (Admin-only audit trail)
router.get(
  "/admin/audit-logs",
  requireAuth,
  requireRoles("admin"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 15));

      const col = collections.auditLogs();
      const [items, total] = await Promise.all([
        col
          .find({})
          .sort({ createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .toArray(),
        col.countDocuments({}),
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
