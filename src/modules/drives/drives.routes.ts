import { Router, type NextFunction, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { collections } from "../../database/mongodb.js";
import { optionalAuth, requireActiveUser, requireAuth, requireRoles } from "../../middlewares/auth.js";
import { DISTRICTS, isValidDistrictUpazila } from "../../shared/data/bangladesh.js";
import { badRequest, conflict, forbidden, notFound } from "../../shared/errors/AppError.js";
import {
  isNotPastDate,
  isValidDateString,
  isValidTimeString,
  todayDhakaDate,
} from "../donations/donations.routes.js";
import type { BloodDriveDoc, BloodDriveStatus } from "../../shared/types/domain.js";

const router = Router();

const DRIVE_STATUSES: readonly BloodDriveStatus[] = ["upcoming", "completed", "canceled"];

const createDriveSchema = z
  .object({
    title: z.string().trim().min(3).max(140),
    district: z
      .string()
      .trim()
      .refine((value) => (DISTRICTS as readonly string[]).includes(value), "Select a valid district"),
    upazila: z.string().trim().min(2).max(100),
    venue: z.string().trim().min(2).max(160),
    address: z.string().trim().min(3).max(240),
    date: z.string().trim().refine(isValidDateString, "Date must be YYYY-MM-DD"),
    startTime: z.string().trim().refine(isValidTimeString, "Start time must be HH:mm"),
    endTime: z.string().trim().refine(isValidTimeString, "End time must be HH:mm"),
    organizer: z.string().trim().min(2).max(120),
    description: z.string().trim().min(10).max(1000),
    capacity: z.union([z.coerce.number().int().min(1).max(1000), z.null()]).optional(),
  })
  .strict();

function serializeDrive(
  doc: BloodDriveDoc,
  extras: { registeredCount?: number; registered?: boolean } = {}
) {
  const registeredCount = extras.registeredCount ?? 0;
  return {
    id: doc._id?.toString() ?? "",
    title: doc.title,
    district: doc.district,
    upazila: doc.upazila,
    venue: doc.venue,
    address: doc.address,
    date: doc.date,
    startTime: doc.startTime,
    endTime: doc.endTime,
    organizer: doc.organizer,
    description: doc.description,
    capacity: doc.capacity ?? null,
    status: doc.status,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    registeredCount,
    spotsLeft:
      doc.capacity != null ? Math.max(0, doc.capacity - registeredCount) : null,
    registered: Boolean(extras.registered),
  };
}

// GET /api/blood-drives?status=all|upcoming|completed|canceled
// Public: upcoming + completed drives. `status=all` (includes canceled) is staff-only.
router.get("/", optionalAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const requested = typeof req.query.status === "string" ? req.query.status : "";
    const isStaff =
      req.user?.status === "active" && (req.user.role === "admin" || req.user.role === "volunteer");

    const filter: Record<string, unknown> = {};
    if (requested === "all" && isStaff) {
      // no status filter
    } else if ((DRIVE_STATUSES as readonly string[]).includes(requested)) {
      filter.status = requested;
    } else {
      filter.status = { $in: ["upcoming", "completed"] };
    }

    const drives = await collections
      .bloodDrives()
      .find(filter)
      .sort({ date: 1, startTime: 1, createdAt: -1 })
      .limit(100)
      .toArray();

    const driveIds = drives.map((d) => d._id).filter((id): id is ObjectId => Boolean(id));
    const [counts, myRegistrations] =
      driveIds.length > 0
        ? await Promise.all([
            collections
              .bloodDriveRegistrations()
              .aggregate<{ _id: ObjectId; count: number }>([
                { $match: { driveId: { $in: driveIds } } },
                { $group: { _id: "$driveId", count: { $sum: 1 } } },
              ])
              .toArray(),
            req.user
              ? collections
                  .bloodDriveRegistrations()
                  .find({ driveId: { $in: driveIds }, userId: req.user.id })
                  .project({ driveId: 1 })
                  .toArray()
              : Promise.resolve([]),
          ])
        : [[], []];

    const countByDrive = new Map(counts.map((row) => [row._id.toString(), row.count]));
    const registeredSet = new Set(myRegistrations.map((row) => row.driveId.toString()));

    res.json({
      success: true,
      data: {
        items: drives.map((doc) =>
          serializeDrive(doc, {
            registeredCount: countByDrive.get(doc._id?.toString() ?? "") ?? 0,
            registered: registeredSet.has(doc._id?.toString() ?? ""),
          })
        ),
        total: drives.length,
      },
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/blood-drives (admin only)
router.post(
  "/",
  requireAuth,
  requireRoles("admin"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = createDriveSchema.parse(req.body);
      if (!isValidDistrictUpazila(parsed.district, parsed.upazila)) {
        throw badRequest("Selected upazila does not belong to the selected district");
      }
      if (!isNotPastDate(parsed.date)) {
        throw badRequest("Blood drive date cannot be in the past");
      }
      if (parsed.endTime <= parsed.startTime) {
        throw badRequest("End time must be after the start time");
      }

      const now = new Date();
      const doc: BloodDriveDoc = {
        title: parsed.title,
        district: parsed.district,
        upazila: parsed.upazila,
        venue: parsed.venue,
        address: parsed.address,
        date: parsed.date,
        startTime: parsed.startTime,
        endTime: parsed.endTime,
        organizer: parsed.organizer,
        description: parsed.description,
        capacity: parsed.capacity ?? 120,
        status: "upcoming",
        createdBy: req.user!.id,
        createdAt: now,
        updatedAt: now,
      };

      const inserted = await collections.bloodDrives().insertOne(doc);
      doc._id = inserted.insertedId;

      await collections.auditLogs().insertOne({
        actorId: req.user!.id,
        actorRole: req.user!.role,
        action: "BLOOD_DRIVE_CREATED",
        targetType: "bloodDrive",
        targetId: inserted.insertedId.toString(),
        changes: { title: doc.title, date: doc.date, district: doc.district, capacity: doc.capacity },
        createdAt: now,
      });

      res.status(201).json({ success: true, data: serializeDrive(doc) });
    } catch (err) {
      next(err);
    }
  }
);

// PATCH /api/blood-drives/:id (admin: change status)
router.patch(
  "/:id",
  requireAuth,
  requireRoles("admin"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!ObjectId.isValid(id)) throw badRequest("Invalid blood drive ID");
      const { status } = z
        .object({ status: z.enum(["upcoming", "completed", "canceled"]) })
        .strict()
        .parse(req.body);

      const drives = collections.bloodDrives();
      const existing = await drives.findOne({ _id: new ObjectId(id) });
      if (!existing) throw notFound("Blood drive not found");
      if (existing.status === status) {
        throw conflict(`Blood drive is already '${status}'`);
      }

      const now = new Date();
      const updated = await drives.findOneAndUpdate(
        { _id: existing._id },
        { $set: { status, updatedAt: now } },
        { returnDocument: "after" }
      );
      if (!updated) throw notFound("Blood drive not found");

      await collections.auditLogs().insertOne({
        actorId: req.user!.id,
        actorRole: req.user!.role,
        action: "BLOOD_DRIVE_STATUS_UPDATED",
        targetType: "bloodDrive",
        targetId: id,
        changes: { previousStatus: existing.status, newStatus: status },
        createdAt: now,
      });

      res.json({ success: true, data: serializeDrive(updated) });
    } catch (err) {
      next(err);
    }
  }
);

// POST /api/blood-drives/:id/register (active signed-in users)
router.post(
  "/:id/register",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!ObjectId.isValid(id)) throw badRequest("Invalid blood drive ID");
      const drive = await collections.bloodDrives().findOne({ _id: new ObjectId(id) });
      if (!drive) throw notFound("Blood drive not found");
      if (drive.status !== "upcoming") {
        throw conflict("Registration is closed for this blood drive");
      }
      if (drive.date < todayDhakaDate()) {
        throw conflict("This blood drive date has already passed");
      }

      const registrations = collections.bloodDriveRegistrations();
      const registeredCount = await registrations.countDocuments({ driveId: drive._id! });
      if (drive.capacity != null && registeredCount >= drive.capacity) {
        throw conflict("This blood drive is full");
      }

      const user = req.user!;
      try {
        await registrations.insertOne({
          driveId: drive._id!,
          userId: user.id,
          name: user.name,
          bloodGroup: user.bloodGroup,
          district: user.district,
          upazila: user.upazila,
          createdAt: new Date(),
        });
      } catch (err) {
        if (err instanceof Error && "code" in err && (err as { code?: number }).code === 11000) {
          throw conflict("You are already registered for this blood drive");
        }
        throw err;
      }

      res.status(201).json({
        success: true,
        data: {
          driveId: id,
          registered: true,
          registeredCount: registeredCount + 1,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

// DELETE /api/blood-drives/:id/register (cancel own registration)
router.delete(
  "/:id/register",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!ObjectId.isValid(id)) throw badRequest("Invalid blood drive ID");
      const result = await collections
        .bloodDriveRegistrations()
        .deleteOne({ driveId: new ObjectId(id), userId: req.user!.id });
      if (result.deletedCount === 0) throw notFound("Registration not found");
      res.json({ success: true, data: { driveId: id, registered: false } });
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/blood-drives/:id/registrations (admin only)
router.get(
  "/:id/registrations",
  requireAuth,
  requireRoles("admin", "volunteer"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!ObjectId.isValid(id)) throw badRequest("Invalid blood drive ID");
      const drive = await collections.bloodDrives().findOne({ _id: new ObjectId(id) });
      if (!drive) throw notFound("Blood drive not found");

      const rows = await collections
        .bloodDriveRegistrations()
        .find({ driveId: drive._id! })
        .sort({ createdAt: 1 })
        .limit(1000)
        .toArray();

      if (req.user!.role !== "admin" && req.user!.role !== "volunteer") {
        throw forbidden("Insufficient role permissions");
      }

      res.json({
        success: true,
        data: {
          driveId: id,
          total: rows.length,
          items: rows.map((row) => ({
            id: row._id?.toString() ?? "",
            userId: row.userId,
            name: row.name,
            bloodGroup: row.bloodGroup,
            district: row.district,
            upazila: row.upazila,
            createdAt: row.createdAt,
          })),
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

export const drivesRouter = router;
