import { Router, type NextFunction, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import multer from "multer";
import { z } from "zod";
import { env } from "../../config/env.js";
import { collections, getDb } from "../../database/mongodb.js";
import { requireActiveUser, requireAuth, requireRoles } from "../../middlewares/auth.js";
import { uploadRateLimiter } from "../../middlewares/rateLimiter.js";
import { BLOOD_GROUPS, isValidDistrictUpazila } from "../../shared/data/bangladesh.js";
import { badRequest, conflict, notFound, serviceUnavailable } from "../../shared/errors/AppError.js";
import { parsePositiveInt } from "../../shared/utils/http.js";
import type { AuthUserDoc, UserRole, UserStatus } from "../../shared/types/domain.js";

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 }, // 2MB
  fileFilter: (_req, file, cb) => {
    if (["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(badRequest("Only JPEG, PNG, and WebP images are allowed"));
    }
  },
});

/** Verify the uploaded bytes actually match an allowed image type (defeats spoofed mimetypes). */
function hasValidImageSignature(buffer: Buffer, mimetype: string): boolean {
  if (buffer.length < 12) return false;
  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isPng =
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a;
  const isWebp =
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP";
  if (mimetype === "image/jpeg") return isJpeg;
  if (mimetype === "image/png") return isPng;
  if (mimetype === "image/webp") return isWebp;
  return false;
}

const httpUrlSchema = z
  .string()
  .trim()
  .url()
  .refine((value) => /^https?:\/\//i.test(value), "Avatar URL must use http or https");

const pauseDateSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Pause date must be YYYY-MM-DD");

const updateProfileSchema = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    avatar: z.union([z.literal(""), httpUrlSchema]).optional(),
    bloodGroup: z.enum(BLOOD_GROUPS).optional(),
    district: z.string().trim().min(2).optional(),
    upazila: z.string().trim().min(2).optional(),
    isAvailable: z.boolean().optional(),
    /** Empty string or null clears the pause. */
    pausedUntil: z.union([pauseDateSchema, z.literal(""), z.null()]).optional(),
  })
  .strict();

function todayDhaka(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(new Date());
}

function isRealDateString(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function buildUserIdFilter(id: string) {
  const filters: Record<string, unknown>[] = [{ id }];
  if (ObjectId.isValid(id)) {
    filters.push({ _id: new ObjectId(id) });
  }
  return { $or: filters };
}

function getCooldownDates(doc: AuthUserDoc) {
  const lastDate = doc.lastDonationDate ? new Date(doc.lastDonationDate) : null;
  const nextDate = lastDate
    ? new Date(lastDate.getTime() + env.DONATION_COOLDOWN_DAYS * 24 * 60 * 60 * 1000)
    : null;
  return {
    lastDonationDate: lastDate ? lastDate.toISOString() : null,
    nextEligibleDate: nextDate ? nextDate.toISOString() : null,
  };
}

function serializeUser(doc: AuthUserDoc) {
  const today = todayDhaka();
  const pausedUntil = doc.pausedUntil ?? null;
  return {
    id: doc.id ?? doc._id?.toString() ?? "",
    name: doc.name,
    email: doc.email,
    avatar: doc.avatar ?? doc.image ?? null,
    role: (doc.role ?? "donor") as UserRole,
    status: (doc.status ?? "active") as UserStatus,
    bloodGroup: doc.bloodGroup ?? "O+",
    district: doc.district ?? "Dhaka",
    upazila: doc.upazila ?? "Dhanmondi",
    isAvailable: doc.isAvailable ?? true,
    pausedUntil,
    isPaused: Boolean(pausedUntil && pausedUntil >= today),
    ...getCooldownDates(doc),
    createdAt: doc.createdAt ?? null,
  };
}

// POST /api/uploads/avatar (registration needs this before login; rate-limited + magic-byte verified)
router.post(
  "/uploads/avatar",
  uploadRateLimiter,
  upload.single("avatar"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.file) {
        throw badRequest("Avatar image file is required");
      }
      if (!hasValidImageSignature(req.file.buffer, req.file.mimetype)) {
        throw badRequest("Uploaded file is not a valid JPEG, PNG, or WebP image");
      }
      if (!env.IMGBB_API_KEY) {
        throw serviceUnavailable(
          "IMGBB_NOT_CONFIGURED",
          "Image uploads are temporarily unavailable. Please paste a direct https image URL instead."
        );
      }

      const formData = new FormData();
      formData.append("image", req.file.buffer.toString("base64"));

      const response = await fetch(
        `https://api.imgbb.com/1/upload?key=${encodeURIComponent(env.IMGBB_API_KEY)}`,
        {
          method: "POST",
          body: formData,
          signal: AbortSignal.timeout(15000),
        }
      );

      if (!response.ok) {
        throw serviceUnavailable("IMGBB_UPLOAD_FAILED", "ImageBB upload service returned an error");
      }

      const json = (await response.json()) as {
        success?: boolean;
        data?: { url?: string; display_url?: string };
      };
      const url = json.data?.display_url ?? json.data?.url;
      if (!json.success || !url) {
        throw serviceUnavailable("IMGBB_UPLOAD_FAILED", "ImageBB did not return a valid image URL");
      }

      res.json({ success: true, data: { url } });
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/users/me
router.get("/users/me", requireAuth, async (req: Request, res: Response) => {
  res.json({ success: true, data: req.user });
});

// PATCH /api/users/me (email is strictly immutable)
router.patch(
  "/users/me",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = updateProfileSchema.parse(req.body);
    const current = req.user!;
    const nextDistrict = parsed.district ?? current.district;
    const nextUpazila = parsed.upazila ?? current.upazila;

    if ((parsed.district || parsed.upazila) && !isValidDistrictUpazila(nextDistrict, nextUpazila)) {
      throw badRequest("Selected upazila does not belong to the selected district");
    }

    const updateFields: Partial<AuthUserDoc> = {
      updatedAt: new Date(),
    };
    if (parsed.name !== undefined) updateFields.name = parsed.name;
    if (parsed.avatar !== undefined) {
      updateFields.avatar = parsed.avatar;
      updateFields.image = parsed.avatar;
    }
    if (parsed.bloodGroup !== undefined) updateFields.bloodGroup = parsed.bloodGroup;
    if (parsed.district !== undefined) updateFields.district = parsed.district;
    if (parsed.upazila !== undefined) updateFields.upazila = parsed.upazila;
    if (parsed.isAvailable !== undefined) updateFields.isAvailable = parsed.isAvailable;
    if (parsed.pausedUntil !== undefined) {
      const pauseValue = parsed.pausedUntil || null;
      if (pauseValue !== null) {
        if (!isRealDateString(pauseValue)) {
          throw badRequest("Pause date must be a real calendar date in YYYY-MM-DD format");
        }
        if (pauseValue < todayDhaka()) {
          throw badRequest("Pause end date cannot be in the past");
        }
      }
      updateFields.pausedUntil = pauseValue;
    }

    const users = collections.users();
    await users.updateOne(buildUserIdFilter(current.id), { $set: updateFields });
    const updated = await users.findOne(buildUserIdFilter(current.id));
    if (!updated) throw notFound("User not found");

    res.json({ success: true, data: serializeUser(updated) });
  } catch (err) {
    next(err);
  }
});

// GET /api/users/me/impact (donor milestone badges + certificate totals from real completed donations)
router.get(
  "/users/me/impact",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const user = req.user!;
      const completedFilter = { status: "done" as const, deletedAt: null, donorId: user.id };
      const [completed, latest, feedbackAgg] = await Promise.all([
        collections.donationRequests().countDocuments(completedFilter),
        collections
          .donationRequests()
          .find(completedFilter, { projection: { donationDate: 1, updatedAt: 1, recipientName: 1 } })
          .sort({ updatedAt: -1 })
          .limit(1)
          .next(),
        collections
          .feedback()
          .aggregate<{ avg: number | null; count: number }>([
            { $match: { donorId: user.id } },
            {
              $group: {
                _id: null,
                avg: { $avg: "$rating" },
                count: { $sum: 1 },
              },
            },
          ])
          .toArray(),
      ]);

      const feedback = feedbackAgg[0];
      res.json({
        success: true,
        data: {
          completedDonations: completed,
          livesImpacted: completed * 3,
          lastCompletedAt: latest?.updatedAt ?? null,
          lastDonationDate: user.lastDonationDate,
          nextEligibleDate: user.nextEligibleDate,
          feedbackCount: feedback?.count ?? 0,
          averageRating: feedback?.avg != null ? Math.round(feedback.avg * 10) / 10 : null,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/admin/users?status=&q=&page=&limit=
router.get(
  "/admin/users",
  requireAuth,
  requireRoles("admin"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const status = typeof req.query.status === "string" ? req.query.status : "";
      const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
      const page = parsePositiveInt(req.query.page, 1, 100000);
      const limit = parsePositiveInt(req.query.limit, 10, 50);

      const filter: Record<string, unknown> = {};
      if (status === "active" || status === "blocked") {
        filter.status = status;
      }
      if (q) {
        const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        filter.$or = [
          { name: { $regex: escaped, $options: "i" } },
          { email: { $regex: escaped, $options: "i" } },
        ];
      }

      const users = collections.users();
      const [items, total] = await Promise.all([
        users
          .find(filter)
          .sort({ createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .toArray(),
        users.countDocuments(filter),
      ]);

      res.json({
        success: true,
        data: {
          items: items.map(serializeUser),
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

// PATCH /api/admin/users/:id/status
router.patch(
  "/admin/users/:id/status",
  requireAuth,
  requireRoles("admin"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { status } = z.object({ status: z.enum(["active", "blocked"]) }).parse(req.body);
      const targetId = String(req.params.id);
      const actor = req.user!;

      if (targetId === actor.id && status === "blocked") {
        throw conflict("Administrators cannot block their own account");
      }

      const users = collections.users();
      const target = await users.findOne(buildUserIdFilter(targetId));
      if (!target) throw notFound("Target user not found");

      if (target.role === "admin" && status === "blocked") {
        const activeAdmins = await users.countDocuments({ role: "admin", status: "active" });
        if (activeAdmins <= 1) {
          throw conflict("Cannot block the last active administrator");
        }
      }

      await users.updateOne(buildUserIdFilter(targetId), {
        $set: { status, updatedAt: new Date() },
      });

      await collections.auditLogs().insertOne({
        actorId: actor.id,
        actorRole: actor.role,
        action: status === "blocked" ? "USER_BLOCKED" : "USER_UNBLOCKED",
        targetType: "user",
        targetId: target.id ?? target._id?.toString() ?? targetId,
        changes: { previousStatus: target.status, newStatus: status },
        createdAt: new Date(),
      });

      await collections.notifications().insertOne({
        userId: target.id ?? target._id?.toString() ?? targetId,
        type: "account_status",
        title: status === "blocked" ? "Account Blocked" : "Account Unblocked",
        message: `An administrator changed your account status to ${status}.`,
        readAt: null,
        createdAt: new Date(),
      });

      const updated = await users.findOne(buildUserIdFilter(targetId));
      res.json({ success: true, data: updated ? serializeUser(updated) : null });
    } catch (err) {
      next(err);
    }
  }
);

// PATCH /api/admin/users/:id/role
router.patch(
  "/admin/users/:id/role",
  requireAuth,
  requireRoles("admin"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { role } = z.object({ role: z.enum(["donor", "volunteer", "admin"]) }).parse(req.body);
      const targetId = String(req.params.id);
      const actor = req.user!;

      const users = collections.users();
      const target = await users.findOne(buildUserIdFilter(targetId));
      if (!target) throw notFound("Target user not found");

      if (target.role === "admin" && role !== "admin") {
        const activeAdmins = await users.countDocuments({ role: "admin", status: "active" });
        if (activeAdmins <= 1) {
          throw conflict("Cannot demote the last active administrator");
        }
      }

      await users.updateOne(buildUserIdFilter(targetId), {
        $set: { role, updatedAt: new Date() },
      });

      await collections.auditLogs().insertOne({
        actorId: actor.id,
        actorRole: actor.role,
        action: "USER_ROLE_UPDATED",
        targetType: "user",
        targetId: target.id ?? target._id?.toString() ?? targetId,
        changes: { previousRole: target.role, newRole: role },
        createdAt: new Date(),
      });

      await collections.notifications().insertOne({
        userId: target.id ?? target._id?.toString() ?? targetId,
        type: "role_updated",
        title: "Role Updated",
        message: `An administrator updated your role from ${target.role} to ${role}.`,
        readAt: null,
        createdAt: new Date(),
      });

      const updated = await users.findOne(buildUserIdFilter(targetId));
      res.json({ success: true, data: updated ? serializeUser(updated) : null });
    } catch (err) {
      next(err);
    }
  }
);

// DELETE /api/admin/users/:id — permanently remove a user account (admin only).
// Guards: never yourself, never the last active administrator. Auth sessions,
// linked login accounts, notifications and blood-drive registrations are removed
// together; donation request history stays intact for audit purposes.
router.delete(
  "/admin/users/:id",
  requireAuth,
  requireRoles("admin"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const targetId = String(req.params.id);
      const actor = req.user!;
      const users = collections.users();
      const target = await users.findOne(buildUserIdFilter(targetId));
      if (!target) throw notFound("Target user not found");

      const resolvedId = target.id ?? target._id?.toString() ?? targetId;
      if (resolvedId === actor.id || targetId === actor.id) {
        throw conflict("Administrators cannot delete their own account");
      }
      if (target.role === "admin") {
        const activeAdmins = await users.countDocuments({ role: "admin", status: "active" });
        if (activeAdmins <= 1) {
          throw conflict("Cannot delete the last active administrator");
        }
      }

      const userIdFilter = {
        $or: [{ userId: resolvedId }, { userId: targetId }],
      };
      await users.deleteOne(buildUserIdFilter(targetId));
      await Promise.all([
        getDb().collection("session").deleteMany(userIdFilter),
        getDb().collection("account").deleteMany(userIdFilter),
        collections.notifications().deleteMany(userIdFilter),
        collections.bloodDriveRegistrations().deleteMany(userIdFilter),
      ]);

      await collections.auditLogs().insertOne({
        actorId: actor.id,
        actorRole: actor.role,
        action: "USER_DELETED",
        targetType: "user",
        targetId: resolvedId,
        changes: {
          name: target.name,
          email: target.email,
          previousRole: target.role,
          previousStatus: target.status,
        },
        createdAt: new Date(),
      });

      res.json({ success: true, data: { id: resolvedId, deleted: true } });
    } catch (err) {
      next(err);
    }
  }
);

export const usersRouter = router;
