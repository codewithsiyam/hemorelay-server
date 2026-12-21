import { Router, type NextFunction, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { collections } from "../../database/mongodb.js";
import { requireActiveUser, requireAuth, requireRoles } from "../../middlewares/auth.js";
import { badRequest, conflict, notFound } from "../../shared/errors/AppError.js";
import { parsePositiveInt } from "../../shared/utils/http.js";
import type { ReportDoc, ReportStatus } from "../../shared/types/domain.js";

const router = Router();

const REPORT_STATUSES: readonly ReportStatus[] = ["open", "resolved", "dismissed"];

const createReportSchema = z
  .object({
    targetType: z.enum(["donationRequest", "user"]),
    targetId: z.string().trim().min(1).max(120),
    reason: z.string().trim().min(3).max(120),
    details: z.string().trim().max(1000).optional().default(""),
  })
  .strict();

const resolveReportSchema = z
  .object({
    status: z.enum(["resolved", "dismissed"]),
    resolutionNote: z.string().trim().max(500).optional().default(""),
  })
  .strict();

function userIdFilter(id: string) {
  const filters: Record<string, unknown>[] = [{ id }];
  if (ObjectId.isValid(id)) filters.push({ _id: new ObjectId(id) });
  return { $or: filters };
}

function serializeReport(doc: ReportDoc) {
  return {
    id: doc._id?.toString() ?? "",
    reporterId: doc.reporterId,
    reporterName: doc.reporterName,
    targetType: doc.targetType,
    targetId: doc.targetId,
    reason: doc.reason,
    details: doc.details,
    status: doc.status,
    resolutionNote: doc.resolutionNote ?? null,
    resolvedBy: doc.resolvedBy ?? null,
    resolvedAt: doc.resolvedAt ?? null,
    createdAt: doc.createdAt,
  };
}

// POST /api/reports (active signed-in users can flag a suspicious request or user)
router.post(
  "/reports",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = createReportSchema.parse(req.body);
      const user = req.user!;

      if (parsed.targetType === "donationRequest") {
        if (!ObjectId.isValid(parsed.targetId)) throw badRequest("Invalid donation request ID");
        const target = await collections
          .donationRequests()
          .findOne({ _id: new ObjectId(parsed.targetId), deletedAt: null });
        if (!target) throw notFound("Donation request not found");
        if (target.requesterId === user.id) {
          throw badRequest("You cannot report your own donation request");
        }
      } else {
        const target = await collections.users().findOne(userIdFilter(parsed.targetId));
        if (!target) throw notFound("User not found");
        const targetId = target.id ?? target._id?.toString() ?? "";
        if (targetId === user.id) throw badRequest("You cannot report your own account");
      }

      const reports = collections.reports();
      const duplicate = await reports.findOne({
        reporterId: user.id,
        targetType: parsed.targetType,
        targetId: parsed.targetId,
        status: "open",
      });
      if (duplicate) throw conflict("You already have an open report for this item");

      const now = new Date();
      const doc: ReportDoc = {
        reporterId: user.id,
        reporterName: user.name,
        targetType: parsed.targetType,
        targetId: parsed.targetId,
        reason: parsed.reason,
        details: parsed.details ?? "",
        status: "open",
        resolutionNote: null,
        resolvedBy: null,
        resolvedAt: null,
        createdAt: now,
      };
      const inserted = await reports.insertOne(doc);
      doc._id = inserted.insertedId;

      res.status(201).json({ success: true, data: serializeReport(doc) });
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/admin/reports?status=open|resolved|dismissed&page=&limit= (admin only)
router.get(
  "/admin/reports",
  requireAuth,
  requireRoles("admin"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const status = typeof req.query.status === "string" ? req.query.status : "";
      const page = parsePositiveInt(req.query.page, 1, 100000);
      const limit = parsePositiveInt(req.query.limit, 20, 50);

      const filter: Record<string, unknown> = {};
      if ((REPORT_STATUSES as readonly string[]).includes(status)) filter.status = status;

      const col = collections.reports();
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
          items: items.map(serializeReport),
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

// PATCH /api/admin/reports/:id (admin resolves or dismisses a report; audited)
router.patch(
  "/admin/reports/:id",
  requireAuth,
  requireRoles("admin"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!ObjectId.isValid(id)) throw badRequest("Invalid report ID");
      const parsed = resolveReportSchema.parse(req.body);
      const col = collections.reports();
      const existing = await col.findOne({ _id: new ObjectId(id) });
      if (!existing) throw notFound("Report not found");
      if (existing.status !== "open") {
        throw conflict(`Report has already been ${existing.status}`);
      }

      const now = new Date();
      const updated = await col.findOneAndUpdate(
        { _id: existing._id, status: "open" },
        {
          $set: {
            status: parsed.status,
            resolutionNote: parsed.resolutionNote || null,
            resolvedBy: req.user!.id,
            resolvedAt: now,
          },
        },
        { returnDocument: "after" }
      );
      if (!updated) throw conflict("Report was already handled by another administrator");

      await collections.auditLogs().insertOne({
        actorId: req.user!.id,
        actorRole: req.user!.role,
        action: parsed.status === "resolved" ? "REPORT_RESOLVED" : "REPORT_DISMISSED",
        targetType: "report",
        targetId: id,
        changes: {
          reportTargetType: existing.targetType,
          reportTargetId: existing.targetId,
          resolutionNote: parsed.resolutionNote || null,
        },
        createdAt: now,
      });

      res.json({ success: true, data: serializeReport(updated) });
    } catch (err) {
      next(err);
    }
  }
);

export const reportsRouter = router;
