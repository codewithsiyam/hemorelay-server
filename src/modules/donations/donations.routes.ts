import { Router, type NextFunction, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { collections } from "../../database/mongodb.js";
import { optionalAuth, requireActiveUser, requireAuth } from "../../middlewares/auth.js";
import { BLOOD_GROUPS, isValidDistrictUpazila } from "../../shared/data/bangladesh.js";
import { badRequest, conflict, forbidden, notFound } from "../../shared/errors/AppError.js";
import type { DonationRequestDoc, DonationStatus } from "../../shared/types/domain.js";

const router = Router();

const createRequestSchema = z
  .object({
    recipientName: z.string().trim().min(2).max(120),
    recipientDistrict: z.string().trim().min(2),
    recipientUpazila: z.string().trim().min(2),
    hospitalName: z.string().trim().min(2).max(200),
    addressLine: z.string().trim().min(3).max(300),
    bloodGroup: z.enum(BLOOD_GROUPS),
    donationDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD"),
    donationTime: z.string().regex(/^\d{2}:\d{2}$/, "Time must be HH:mm"),
    requestMessage: z.string().trim().min(5).max(1000),
  })
  .strict();

const updateRequestSchema = createRequestSchema.partial().strict();

const updateStatusSchema = z
  .object({
    status: z.enum(["pending", "inprogress", "done", "canceled"]),
    reason: z.string().trim().max(300).optional(),
  })
  .strict();

function serializeRequest(doc: DonationRequestDoc, includePrivateContact = true) {
  return {
    id: doc._id?.toString() ?? "",
    requesterId: doc.requesterId,
    requesterName: doc.requesterName,
    ...(includePrivateContact ? { requesterEmail: doc.requesterEmail } : {}),
    recipientName: doc.recipientName,
    recipientDistrict: doc.recipientDistrict,
    recipientUpazila: doc.recipientUpazila,
    hospitalName: doc.hospitalName,
    addressLine: doc.addressLine,
    bloodGroup: doc.bloodGroup,
    donationDate: doc.donationDate,
    donationTime: doc.donationTime,
    requestMessage: doc.requestMessage,
    status: doc.status,
    donorId: doc.donorId,
    donorName: doc.status === "inprogress" || doc.status === "done" ? doc.donorName : null,
    donorEmail:
      includePrivateContact && (doc.status === "inprogress" || doc.status === "done")
        ? doc.donorEmail
        : null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

// GET /api/donation-requests
// Public scope: pending only. Authenticated scope: mine (donor), all (admin/volunteer).
router.get("/", optionalAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const scope = typeof req.query.scope === "string" ? req.query.scope : "public";
    const statusParam = typeof req.query.status === "string" ? req.query.status : "";
    const bloodGroup = typeof req.query.bloodGroup === "string" ? req.query.bloodGroup : "";
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 10));

    const filter: Record<string, unknown> = { deletedAt: null };
    let includePrivateContact = false;

    if (scope === "public" || !req.user) {
      filter.status = "pending";
    } else if (scope === "mine") {
      filter.requesterId = req.user.id;
      includePrivateContact = true;
      if (["pending", "inprogress", "done", "canceled"].includes(statusParam)) {
        filter.status = statusParam;
      }
    } else if (scope === "all") {
      if (req.user.role !== "admin" && req.user.role !== "volunteer") {
        throw forbidden("Only administrators and volunteers can view all donation requests");
      }
      includePrivateContact = true;
      if (["pending", "inprogress", "done", "canceled"].includes(statusParam)) {
        filter.status = statusParam;
      }
    } else {
      throw badRequest("Invalid scope parameter");
    }

    if (bloodGroup && (BLOOD_GROUPS as readonly string[]).includes(bloodGroup)) {
      filter.bloodGroup = bloodGroup;
    }

    const col = collections.donationRequests();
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
        items: items.map((doc) => serializeRequest(doc, includePrivateContact)),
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
});

// GET /api/donation-requests/:id (private details + status timeline)
router.get("/:id", requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = String(req.params.id);
    if (!ObjectId.isValid(id)) throw badRequest("Invalid donation request ID");

    const doc = await collections.donationRequests().findOne({
      _id: new ObjectId(id),
      deletedAt: null,
    });
    if (!doc) throw notFound("Donation request not found");

    const history = await collections
      .statusHistory()
      .find({ requestId: doc._id })
      .sort({ createdAt: 1 })
      .toArray();

    res.json({
      success: true,
      data: {
        ...serializeRequest(doc, true),
        timeline: history.map((h) => ({
          id: h._id?.toString() ?? "",
          fromStatus: h.fromStatus,
          toStatus: h.toStatus,
          actorRole: h.actorRole,
          reason: h.reason ?? null,
          createdAt: h.createdAt,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/donation-requests (active authenticated user only; status always pending)
router.post(
  "/",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = createRequestSchema.parse(req.body);
      if (!isValidDistrictUpazila(parsed.recipientDistrict, parsed.recipientUpazila)) {
        throw badRequest("Selected recipient upazila does not belong to the selected district");
      }

      const now = new Date();
      const user = req.user!;
      const doc: DonationRequestDoc = {
        requesterId: user.id,
        requesterName: user.name,
        requesterEmail: user.email,
        recipientName: parsed.recipientName,
        recipientDistrict: parsed.recipientDistrict,
        recipientUpazila: parsed.recipientUpazila,
        hospitalName: parsed.hospitalName,
        addressLine: parsed.addressLine,
        bloodGroup: parsed.bloodGroup,
        donationDate: parsed.donationDate,
        donationTime: parsed.donationTime,
        requestMessage: parsed.requestMessage,
        status: "pending",
        donorId: null,
        donorName: null,
        donorEmail: null,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };

      const result = await collections.donationRequests().insertOne(doc);
      doc._id = result.insertedId;

      await collections.statusHistory().insertOne({
        requestId: result.insertedId,
        actorId: user.id,
        actorRole: user.role,
        fromStatus: null,
        toStatus: "pending",
        reason: "Donation request created",
        createdAt: now,
      });

      res.status(201).json({ success: true, data: serializeRequest(doc, true) });
    } catch (err) {
      next(err);
    }
  }
);

// PATCH /api/donation-requests/:id (owner or admin only; volunteer is restricted per Sec 4.3)
router.patch(
  "/:id",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!ObjectId.isValid(id)) throw badRequest("Invalid donation request ID");

      const parsed = updateRequestSchema.parse(req.body);
      const col = collections.donationRequests();
      const existing = await col.findOne({ _id: new ObjectId(id), deletedAt: null });
      if (!existing) throw notFound("Donation request not found");

      const user = req.user!;
      const isOwner = existing.requesterId === user.id;
      const isAdmin = user.role === "admin";
      if (!isOwner && !isAdmin) {
        throw forbidden("Only the requester or an administrator can edit this donation request");
      }

      const nextDistrict = parsed.recipientDistrict ?? existing.recipientDistrict;
      const nextUpazila = parsed.recipientUpazila ?? existing.recipientUpazila;
      if (
        (parsed.recipientDistrict || parsed.recipientUpazila) &&
        !isValidDistrictUpazila(nextDistrict, nextUpazila)
      ) {
        throw badRequest("Selected recipient upazila does not belong to the selected district");
      }

      await col.updateOne(
        { _id: existing._id },
        { $set: { ...parsed, updatedAt: new Date() } }
      );

      const updated = await col.findOne({ _id: existing._id });
      res.json({ success: true, data: updated ? serializeRequest(updated, true) : null });
    } catch (err) {
      next(err);
    }
  }
);

// DELETE /api/donation-requests/:id (owner or admin only; audited soft-delete)
router.delete(
  "/:id",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!ObjectId.isValid(id)) throw badRequest("Invalid donation request ID");

      const col = collections.donationRequests();
      const existing = await col.findOne({ _id: new ObjectId(id), deletedAt: null });
      if (!existing) throw notFound("Donation request not found");

      const user = req.user!;
      if (existing.requesterId !== user.id && user.role !== "admin") {
        throw forbidden("Only the requester or an administrator can delete this donation request");
      }

      const now = new Date();
      await col.updateOne({ _id: existing._id }, { $set: { deletedAt: now, updatedAt: now } });

      await collections.auditLogs().insertOne({
        actorId: user.id,
        actorRole: user.role,
        action: "DONATION_REQUEST_DELETED",
        targetType: "donationRequest",
        targetId: id,
        changes: { previousStatus: existing.status },
        createdAt: now,
      });

      res.json({ success: true, data: { id, deleted: true } });
    } catch (err) {
      next(err);
    }
  }
);

// POST /api/donation-requests/:id/claim (atomic pending -> inprogress)
router.post(
  "/:id/claim",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!ObjectId.isValid(id)) throw badRequest("Invalid donation request ID");

      const user = req.user!;
      const col = collections.donationRequests();
      const existing = await col.findOne({ _id: new ObjectId(id), deletedAt: null });
      if (!existing) throw notFound("Donation request not found");

      if (existing.requesterId === user.id) {
        throw badRequest("You cannot claim your own donation request");
      }

      const now = new Date();
      const updated = await col.findOneAndUpdate(
        { _id: new ObjectId(id), status: "pending", deletedAt: null },
        {
          $set: {
            status: "inprogress",
            donorId: user.id,
            donorName: user.name,
            donorEmail: user.email,
            updatedAt: now,
          },
        },
        { returnDocument: "after" }
      );

      if (!updated) {
        throw conflict("This donation request has already been claimed by another donor");
      }

      await collections.statusHistory().insertOne({
        requestId: updated._id!,
        actorId: user.id,
        actorRole: user.role,
        fromStatus: "pending",
        toStatus: "inprogress",
        reason: `Claimed by donor ${user.name}`,
        createdAt: now,
      });

      await collections.notifications().insertOne({
        userId: updated.requesterId,
        type: "request_claimed",
        title: "Donor Claimed Your Request",
        message: `${user.name} (${user.bloodGroup}) has accepted your blood donation request for ${updated.recipientName}.`,
        readAt: null,
        createdAt: now,
      });

      res.json({ success: true, data: serializeRequest(updated, true) });
    } catch (err) {
      next(err);
    }
  }
);

// PATCH /api/donation-requests/:id/status
router.patch(
  "/:id/status",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!ObjectId.isValid(id)) throw badRequest("Invalid donation request ID");

      const { status: nextStatus, reason } = updateStatusSchema.parse(req.body);
      const col = collections.donationRequests();
      const existing = await col.findOne({ _id: new ObjectId(id), deletedAt: null });
      if (!existing) throw notFound("Donation request not found");

      const user = req.user!;
      const currentStatus: DonationStatus = existing.status;

      if (currentStatus === nextStatus) {
        throw badRequest(`Request is already in '${currentStatus}' status`);
      }

      // State machine & RBAC enforcement
      if (user.role === "admin") {
        // Admin can override with audit
      } else if (user.role === "volunteer") {
        // Sec 4.3: Volunteer can update status only on inprogress -> done/canceled
        if (currentStatus !== "inprogress" || !["done", "canceled"].includes(nextStatus)) {
          throw forbidden("Volunteers may only transition in-progress requests to done or canceled");
        }
      } else {
        // Donor: only assigned donor can mark inprogress -> done or canceled
        if (existing.donorId !== user.id) {
          throw forbidden("Only the assigned donor can update the status of this request");
        }
        if (currentStatus !== "inprogress" || !["done", "canceled"].includes(nextStatus)) {
          throw forbidden("Status can only change from inprogress to done or canceled");
        }
      }

      const now = new Date();
      await col.updateOne(
        { _id: existing._id },
        { $set: { status: nextStatus, updatedAt: now } }
      );

      await collections.statusHistory().insertOne({
        requestId: existing._id!,
        actorId: user.id,
        actorRole: user.role,
        fromStatus: currentStatus,
        toStatus: nextStatus,
        reason: reason ?? `Status updated to ${nextStatus}`,
        createdAt: now,
      });

      // Update donor cooldown tracker when a donation is completed
      if (nextStatus === "done" && existing.donorId) {
        const donorFilters: Record<string, unknown>[] = [{ id: existing.donorId }];
        if (ObjectId.isValid(existing.donorId)) {
          donorFilters.push({ _id: new ObjectId(existing.donorId) });
        }
        await collections
          .users()
          .updateOne({ $or: donorFilters }, { $set: { lastDonationDate: now, updatedAt: now } });
      }

      await collections.notifications().insertOne({
        userId: existing.requesterId,
        type: "status_updated",
        title: `Request Marked ${nextStatus.toUpperCase()}`,
        message: `Blood donation request for ${existing.recipientName} was updated from ${currentStatus} to ${nextStatus}.`,
        readAt: null,
        createdAt: now,
      });

      const updated = await col.findOne({ _id: existing._id });
      res.json({ success: true, data: updated ? serializeRequest(updated, true) : null });
    } catch (err) {
      next(err);
    }
  }
);

export const donationsRouter = router;
