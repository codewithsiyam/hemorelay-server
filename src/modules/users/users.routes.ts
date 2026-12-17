import { Router, type NextFunction, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import multer from "multer";
import { z } from "zod";
import { env } from "../../config/env.js";
import { collections } from "../../database/mongodb.js";
import { requireAuth, requireRoles } from "../../middlewares/auth.js";
import { BLOOD_GROUPS, isValidDistrictUpazila } from "../../shared/data/bangladesh.js";
import { badRequest, conflict, notFound, serviceUnavailable } from "../../shared/errors/AppError.js";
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

const updateProfileSchema = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    avatar: z.string().url().or(z.literal("")).optional(),
    bloodGroup: z.enum(BLOOD_GROUPS).optional(),
    district: z.string().trim().min(2).optional(),
    upazila: z.string().trim().min(2).optional(),
    isAvailable: z.boolean().optional(),
  })
  .strict();

function buildUserIdFilter(id: string) {
  const filters: Record<string, unknown>[] = [{ id }];
  if (ObjectId.isValid(id)) {
    filters.push({ _id: new ObjectId(id) });
  }
  return { $or: filters };
}

function serializeUser(doc: AuthUserDoc) {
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
    createdAt: doc.createdAt ?? null,
  };
}

// POST /api/uploads/avatar (public for registration + profile)
router.post(
  "/uploads/avatar",
  upload.single("avatar"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.file) {
        throw badRequest("Avatar image file is required");
      }
      if (!env.IMGBB_API_KEY) {
        throw serviceUnavailable(
          "IMGBB_NOT_CONFIGURED",
          "ImageBB API key is not configured on the server. You may paste a direct image URL or configure IMGBB_API_KEY."
        );
      }

      const formData = new FormData();
      formData.append("image", req.file.buffer.toString("base64"));

      const response = await fetch(
        `https://api.imgbb.com/1/upload?key=${encodeURIComponent(env.IMGBB_API_KEY)}`,
        {
          method: "POST",
          body: formData,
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
router.patch("/users/me", requireAuth, async (req: Request, res: Response, next: NextFunction) => {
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

    const users = collections.users();
    await users.updateOne(buildUserIdFilter(current.id), { $set: updateFields });
    const updated = await users.findOne(buildUserIdFilter(current.id));
    if (!updated) throw notFound("User not found");

    res.json({ success: true, data: serializeUser(updated) });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/users?status=&q=&page=&limit=
router.get(
  "/admin/users",
  requireAuth,
  requireRoles("admin"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const status = typeof req.query.status === "string" ? req.query.status : "";
      const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 10));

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

export const usersRouter = router;
