import { Router, type NextFunction, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { env } from "../../config/env.js";
import { collections } from "../../database/mongodb.js";
import { optionalAuth, requireActiveUser, requireAuth } from "../../middlewares/auth.js";
import { BLOOD_GROUPS, DISTRICTS, isValidDistrictUpazila } from "../../shared/data/bangladesh.js";
import { getCompatibleDonorGroups } from "../../shared/data/bloodCompatibility.js";
import {
  badRequest,
  conflict,
  forbidden,
  notFound,
  unauthorized,
} from "../../shared/errors/AppError.js";
import { parsePositiveInt } from "../../shared/utils/http.js";
import type {
  DonationRequestDoc,
  DonationStatus,
  FeedbackDoc,
  RequestMessageDoc,
  RequestUrgency,
} from "../../shared/types/domain.js";

const router = Router();

const DONATION_STATUSES: readonly DonationStatus[] = ["pending", "inprogress", "done", "canceled"];
const REQUEST_URGENCIES: readonly RequestUrgency[] = ["normal", "urgent", "critical"];

/** Today's calendar date (YYYY-MM-DD) in Bangladesh time. */
export function todayDhakaDate(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(now);
}

/** True when a donor profile is paused for today or a future date. */
export function isPausedOnDate(pausedUntil: string | null | undefined, today: string): boolean {
  return Boolean(pausedUntil && pausedUntil >= today);
}

/**
 * Date on which a donor becomes eligible again after a whole-blood donation.
 * Returns null when the donor has no recorded donation date.
 */
export function getCooldownEligibleDate(
  lastDonationDate: Date | string | null | undefined,
  cooldownDays: number = env.DONATION_COOLDOWN_DAYS
): Date | null {
  if (!lastDonationDate) return null;
  const donated = new Date(lastDonationDate);
  if (Number.isNaN(donated.getTime())) return null;
  return new Date(donated.getTime() + cooldownDays * 24 * 60 * 60 * 1000);
}

/** True while the donor is still inside the post-donation cooldown window. */
export function isInDonationCooldown(
  lastDonationDate: Date | string | null | undefined,
  now: Date = new Date(),
  cooldownDays: number = env.DONATION_COOLDOWN_DAYS
): boolean {
  const eligible = getCooldownEligibleDate(lastDonationDate, cooldownDays);
  return Boolean(eligible && eligible.getTime() > now.getTime());
}

/** Real calendar date in YYYY-MM-DD form. */
export function isValidDateString(value: string): boolean {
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

/** True when the YYYY-MM-DD value is today or later in Bangladesh time. */
export function isNotPastDate(value: string): boolean {
  if (!isValidDateString(value)) return false;
  const todayDhaka = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(
    new Date()
  );
  return value >= todayDhaka;
}

export function isValidTimeString(value: string): boolean {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return false;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59;
}

const createRequestSchema = z
  .object({
    recipientName: z.string().trim().min(2).max(120),
    recipientDistrict: z
      .string()
      .trim()
      .refine(
        (value) => (DISTRICTS as readonly string[]).includes(value),
        "Select a valid Bangladesh district"
      ),
    recipientUpazila: z.string().trim().min(2).max(100),
    hospitalName: z.string().trim().min(2).max(200),
    addressLine: z.string().trim().min(3).max(300),
    bloodGroup: z.enum(BLOOD_GROUPS),
    donationDate: z
      .string()
      .refine(isValidDateString, "Date must be a real calendar date in YYYY-MM-DD format")
      .refine(isNotPastDate, "Donation date cannot be in the past"),
    donationTime: z.string().refine(isValidTimeString, "Time must be a valid 24-hour HH:mm value"),
    requestMessage: z.string().trim().min(5).max(1000),
    urgency: z.enum(["normal", "urgent", "critical"]).optional(),
    unitsNeeded: z.coerce.number().int().min(1).max(10).optional(),
  })
  .strict();

const updateRequestSchema = createRequestSchema.partial().strict();

const feedbackSchema = z
  .object({
    rating: z.coerce.number().int().min(1).max(5),
    message: z.string().trim().max(600).optional().default(""),
  })
  .strict();

const updateStatusSchema = z
  .object({
    status: z.enum(["pending", "inprogress", "done", "canceled"]),
    reason: z.string().trim().max(300).optional(),
  })
  .strict();

const messageSchema = z
  .object({
    body: z.string().trim().min(1, "Write a message first").max(1000, "Message is too long"),
  })
  .strict();

function serializeMessage(doc: RequestMessageDoc) {
  return {
    id: doc._id?.toString() ?? "",
    requestId: doc.requestId.toString(),
    senderId: doc.senderId,
    senderName: doc.senderName,
    senderRole: doc.senderRole,
    body: doc.body,
    createdAt: doc.createdAt,
  };
}

/**
 * Allowed status changes enforced after RBAC checks.
 * pending -> inprogress happens only through the atomic /claim endpoint.
 */
export function isAllowedTransition(from: DonationStatus, to: DonationStatus): boolean {
  if (from === "pending") return to === "canceled";
  if (from === "inprogress") return to === "done" || to === "canceled";
  return false;
}

const PUBLIC_FIELDS = [
  "id",
  "recipientName",
  "recipientDistrict",
  "recipientUpazila",
  "bloodGroup",
  "donationDate",
  "donationTime",
  "urgency",
  "unitsNeeded",
  "status",
  "createdAt",
  "updatedAt",
] as const;

/**
 * Public listings never expose requester/donor identity, contact details, hospital,
 * address, or the request message. Those fields are only returned for private scopes.
 */
export function serializeRequest(
  doc: DonationRequestDoc,
  includePrivate = true,
  options: { showEmails?: boolean } = {}
) {
  const showEmails = options.showEmails ?? includePrivate;
  const base = {
    id: doc._id?.toString() ?? "",
    recipientName: doc.recipientName,
    recipientDistrict: doc.recipientDistrict,
    recipientUpazila: doc.recipientUpazila,
    bloodGroup: doc.bloodGroup,
    donationDate: doc.donationDate,
    donationTime: doc.donationTime,
    urgency: doc.urgency ?? "normal",
    unitsNeeded: doc.unitsNeeded ?? 1,
    status: doc.status,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };

  if (!includePrivate) return base;

  const donorVisible = doc.status === "inprogress" || doc.status === "done";
  return {
    ...base,
    requesterId: doc.requesterId,
    requesterName: doc.requesterName,
    ...(showEmails ? { requesterEmail: doc.requesterEmail } : {}),
    hospitalName: doc.hospitalName,
    addressLine: doc.addressLine,
    requestMessage: doc.requestMessage,
    donorId: doc.donorId,
    donorName: donorVisible ? doc.donorName : null,
    donorEmail: showEmails && donorVisible ? doc.donorEmail : null,
  };
}

const publicSerializeFields = PUBLIC_FIELDS; // documented field contract for public scope

// GET /api/donation-requests
// Public scope: pending only, public fields only.
// Authenticated scopes: mine (requests I created), pledged (requests I claimed as donor),
// all (admin/volunteer only).
router.get("/", optionalAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const scope = typeof req.query.scope === "string" && req.query.scope ? req.query.scope : "public";
    const statusParam = typeof req.query.status === "string" ? req.query.status : "";
    const bloodGroup = typeof req.query.bloodGroup === "string" ? req.query.bloodGroup : "";
    const district = typeof req.query.district === "string" ? req.query.district : "";
    const urgencyParam =
      typeof req.query.urgency === "string" &&
      (REQUEST_URGENCIES as readonly string[]).includes(req.query.urgency)
        ? req.query.urgency
        : "";
    const sortParam = req.query.sort === "urgent" ? "urgent" : "latest";
    const page = parsePositiveInt(req.query.page, 1, 100000);
    const limit = parsePositiveInt(req.query.limit, 10, 50);

    if (!["public", "mine", "pledged", "all"].includes(scope)) {
      throw badRequest("Invalid scope parameter");
    }
    if (scope !== "public" && !req.user) {
      throw unauthorized("Authentication required for this scope");
    }
    if (scope !== "public" && req.user?.status !== "active") {
      throw forbidden("Your account is blocked. Contact an administrator.");
    }

    const filter: Record<string, unknown> = { deletedAt: null };
    let includePrivateContact = false;

    if (scope === "public") {
      filter.status = "pending";
    } else if (scope === "mine") {
      filter.requesterId = req.user!.id;
      includePrivateContact = true;
      if ((DONATION_STATUSES as readonly string[]).includes(statusParam)) {
        filter.status = statusParam;
      }
    } else if (scope === "pledged") {
      filter.donorId = req.user!.id;
      includePrivateContact = true;
      if ((DONATION_STATUSES as readonly string[]).includes(statusParam)) {
        filter.status = statusParam;
      }
    } else {
      if (req.user!.role !== "admin" && req.user!.role !== "volunteer") {
        throw forbidden("Only administrators and volunteers can view all donation requests");
      }
      includePrivateContact = true;
      if ((DONATION_STATUSES as readonly string[]).includes(statusParam)) {
        filter.status = statusParam;
      }
    }

    if (bloodGroup && (BLOOD_GROUPS as readonly string[]).includes(bloodGroup)) {
      filter.bloodGroup = bloodGroup;
    }
    if (district && (DISTRICTS as readonly string[]).includes(district)) {
      filter.recipientDistrict = district;
    }
    if (urgencyParam) {
      filter.urgency = urgencyParam;
    }

    const sortOrder: Record<string, 1 | -1> =
      sortParam === "urgent"
        ? { donationDate: 1, donationTime: 1, createdAt: -1 }
        : { createdAt: -1 };

    const col = collections.donationRequests();
    const [items, total] = await Promise.all([
      col
        .find(filter)
        .sort(sortOrder)
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      col.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: {
        items: items.map((doc) => serializeRequest(doc, includePrivateContact)),
        fields: includePrivateContact ? undefined : publicSerializeFields,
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
router.get(
  "/:id",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!ObjectId.isValid(id)) throw badRequest("Invalid donation request ID");

      const doc = await collections.donationRequests().findOne({
        _id: new ObjectId(id),
        deletedAt: null,
      });
      if (!doc) throw notFound("Donation request not found");

      const user = req.user!;
      const isRequester = doc.requesterId === user.id;
      const isAssignedDonor = Boolean(doc.donorId) && doc.donorId === user.id;
      const isPrivileged = user.role === "admin" || user.role === "volunteer";
      const showEmails = isRequester || isAssignedDonor || isPrivileged;
      const showTimeline = isRequester || isAssignedDonor || isPrivileged;

      const timeline = showTimeline
        ? await collections
            .statusHistory()
            .find({ requestId: doc._id })
            .sort({ createdAt: 1 })
            .toArray()
        : [];

      res.json({
        success: true,
        data: {
          ...serializeRequest(doc, true, { showEmails }),
          timeline: timeline.map((h) => ({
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
  }
);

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
        urgency: parsed.urgency ?? "normal",
        unitsNeeded: parsed.unitsNeeded ?? 1,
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

      // Smart donor matching: notify compatible, active, available and non-paused
      // donors in the same district. Notification insert failures must not fail creation.
      try {
        const compatibleGroups = getCompatibleDonorGroups(doc.bloodGroup);
        const today = todayDhakaDate(now);
        const cooldownCutoff = new Date(
          now.getTime() - env.DONATION_COOLDOWN_DAYS * 24 * 60 * 60 * 1000
        );
        const matchedDonors = await collections
          .users()
          .find(
            {
              role: "donor",
              status: "active",
              isAvailable: { $ne: false },
              bloodGroup: { $in: [...compatibleGroups] },
              district: doc.recipientDistrict,
              pausedUntil: { $not: { $gte: today } },
              $or: [{ id: { $ne: user.id } }, { id: { $exists: false } }],
              // Do not alert donors who are still inside the post-donation cooldown window.
              $and: [
                {
                  $or: [
                    { lastDonationDate: null },
                    { lastDonationDate: { $exists: false } },
                    { lastDonationDate: { $lte: cooldownCutoff } },
                  ],
                },
              ],
            },
            { projection: { id: 1, _id: 1, email: 1 } }
          )
          .limit(100)
          .toArray();

        const matchTargets = new Set<string>();
        for (const donor of matchedDonors) {
          const targetId = donor.id ?? donor._id?.toString() ?? "";
          if (targetId && targetId !== user.id) matchTargets.add(targetId);
        }

        if (matchTargets.size > 0) {
          const urgencyLabel =
            doc.urgency === "critical"
              ? "Critical"
              : doc.urgency === "urgent"
                ? "Urgent"
                : "New";
          await collections.notifications().insertMany(
            [...matchTargets].map((userId) => ({
              userId,
              type: "request_match" as const,
              title: `${urgencyLabel} ${doc.bloodGroup} blood request near you`,
              message: `${doc.requesterName} needs ${doc.unitsNeeded ?? 1} unit(s) for ${doc.recipientName} at ${doc.hospitalName}, ${doc.recipientUpazila}, ${doc.recipientDistrict} on ${doc.donationDate} at ${doc.donationTime}.`,
              link: `/donation-requests/${result.insertedId.toString()}`,
              readAt: null,
              createdAt: now,
            }))
          );
        }
      } catch (matchErr) {
        console.error("Smart donor matching notification failed:", matchErr);
      }

      res.status(201).json({ success: true, data: serializeRequest(doc, true) });
    } catch (err) {
      next(err);
    }
  }
);

// PATCH /api/donation-requests/:id
// Requester may edit only while pending; admin may edit any request (audited).
// Volunteer is read/status-only per PDF Sec 4.3.
router.patch(
  "/:id",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!ObjectId.isValid(id)) throw badRequest("Invalid donation request ID");

      const parsed = updateRequestSchema.parse(req.body);
      if (Object.keys(parsed).length === 0) {
        throw badRequest("Provide at least one field to update");
      }

      const col = collections.donationRequests();
      const existing = await col.findOne({ _id: new ObjectId(id), deletedAt: null });
      if (!existing) throw notFound("Donation request not found");

      const user = req.user!;
      const isOwner = existing.requesterId === user.id;
      const isAdmin = user.role === "admin";
      if (!isOwner && !isAdmin) {
        throw forbidden("Only the requester or an administrator can edit this donation request");
      }
      if (isOwner && !isAdmin && existing.status !== "pending") {
        throw conflict("Only pending requests can be edited");
      }

      if (parsed.donationDate !== undefined && !isNotPastDate(parsed.donationDate)) {
        throw badRequest("Donation date cannot be in the past");
      }

      const nextDistrict = parsed.recipientDistrict ?? existing.recipientDistrict;
      const nextUpazila = parsed.recipientUpazila ?? existing.recipientUpazila;
      if (
        (parsed.recipientDistrict || parsed.recipientUpazila) &&
        !isValidDistrictUpazila(nextDistrict, nextUpazila)
      ) {
        throw badRequest("Selected recipient upazila does not belong to the selected district");
      }

      const now = new Date();
      const updateFilter: Record<string, unknown> = { _id: existing._id, deletedAt: null };
      if (!isAdmin) updateFilter.status = "pending";

      const result = await col.updateOne(updateFilter, {
        $set: { ...parsed, updatedAt: now },
      });
      if (result.matchedCount === 0) {
        throw conflict("Request could not be updated because its status changed");
      }

      if (isAdmin) {
        await collections.auditLogs().insertOne({
          actorId: user.id,
          actorRole: user.role,
          action: "DONATION_REQUEST_EDITED",
          targetType: "donationRequest",
          targetId: id,
          changes: { fields: Object.keys(parsed), previousStatus: existing.status },
          createdAt: now,
        });
      }

      const updated = await col.findOne({ _id: existing._id });
      res.json({ success: true, data: updated ? serializeRequest(updated, true) : null });
    } catch (err) {
      next(err);
    }
  }
);

// DELETE /api/donation-requests/:id
// Requester may delete only pending requests; admin may soft-delete any request (audited).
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
      const isOwner = existing.requesterId === user.id;
      const isAdmin = user.role === "admin";
      if (!isOwner && !isAdmin) {
        throw forbidden("Only the requester or an administrator can delete this donation request");
      }
      if (isOwner && !isAdmin && existing.status !== "pending") {
        throw conflict("Only pending requests can be deleted");
      }

      const now = new Date();
      const deleteFilter: Record<string, unknown> = { _id: existing._id, deletedAt: null };
      if (!isAdmin) deleteFilter.status = "pending";

      const result = await col.updateOne(deleteFilter, {
        $set: { deletedAt: now, updatedAt: now },
      });
      if (result.matchedCount === 0) {
        throw conflict("Request could not be deleted because its status changed");
      }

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
      if (existing.status !== "pending") {
        throw conflict(`This donation request is already '${existing.status}'`);
      }

      const now = new Date();
      // Server-authoritative donor eligibility: block claims during the post-donation cooldown.
      const donorFilters: Record<string, unknown>[] = [{ id: user.id }];
      if (ObjectId.isValid(user.id)) donorFilters.push({ _id: new ObjectId(user.id) });
      const donorProfile = await collections
        .users()
        .findOne({ $or: donorFilters }, { projection: { lastDonationDate: 1 } });
      if (isInDonationCooldown(donorProfile?.lastDonationDate, now)) {
        const eligibleOn = getCooldownEligibleDate(donorProfile?.lastDonationDate, env.DONATION_COOLDOWN_DAYS)!;
        throw forbidden(
          `You are in the ${env.DONATION_COOLDOWN_DAYS}-day post-donation cooldown. You can donate again from ${todayDhakaDate(eligibleOn)}.`
        );
      }

      const updated = await col.findOneAndUpdate(
        { _id: new ObjectId(id), status: "pending", donorId: null, deletedAt: null },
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
        link: `/donation-requests/${updated._id!.toString()}`,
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
      if (!isAllowedTransition(currentStatus, nextStatus)) {
        throw conflict(`Cannot change status from '${currentStatus}' to '${nextStatus}'`);
      }

      // State machine & RBAC enforcement
      if (user.role === "admin") {
        // Admin can manage all requests; change is audited below.
      } else if (user.role === "volunteer") {
        // Sec 4.3: Volunteer can update status only, inprogress -> done/canceled
        if (currentStatus !== "inprogress" || !["done", "canceled"].includes(nextStatus)) {
          throw forbidden("Volunteers may only transition in-progress requests to done or canceled");
        }
      } else if (existing.requesterId === user.id) {
        // Requester can cancel their own pending request
        if (currentStatus !== "pending" || nextStatus !== "canceled") {
          throw forbidden("You can only cancel your own pending request");
        }
      } else {
        // Donor: only the assigned donor can mark inprogress -> done or canceled
        if (existing.donorId !== user.id) {
          throw forbidden("Only the assigned donor can update the status of this request");
        }
        if (currentStatus !== "inprogress" || !["done", "canceled"].includes(nextStatus)) {
          throw forbidden("Status can only change from inprogress to done or canceled");
        }
      }

      const now = new Date();
      // Atomic conditional update prevents concurrent transitions from overwriting each other
      const result = await col.updateOne(
        { _id: existing._id, status: currentStatus, deletedAt: null },
        { $set: { status: nextStatus, updatedAt: now } }
      );
      if (result.modifiedCount === 0) {
        throw conflict("Request status changed elsewhere. Refresh and try again.");
      }

      await collections.statusHistory().insertOne({
        requestId: existing._id!,
        actorId: user.id,
        actorRole: user.role,
        fromStatus: currentStatus,
        toStatus: nextStatus,
        reason: reason ?? `Status updated to ${nextStatus}`,
        createdAt: now,
      });

      if (user.role === "admin") {
        await collections.auditLogs().insertOne({
          actorId: user.id,
          actorRole: user.role,
          action: "DONATION_REQUEST_STATUS_OVERRIDE",
          targetType: "donationRequest",
          targetId: id,
          changes: { previousStatus: currentStatus, newStatus: nextStatus, reason: reason ?? null },
          createdAt: now,
        });
      }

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

      const notificationTargets = new Set<string>([existing.requesterId]);
      if (existing.donorId && existing.donorId !== user.id) notificationTargets.add(existing.donorId);
      notificationTargets.delete(user.id);

      if (notificationTargets.size > 0) {
        await collections.notifications().insertMany(
          [...notificationTargets].map((userId) => ({
            userId,
            type: "status_updated" as const,
            title: `Request Marked ${nextStatus.toUpperCase()}`,
            message: `Blood donation request for ${existing.recipientName} was updated from ${currentStatus} to ${nextStatus}.`,
            link: `/donation-requests/${id}`,
            readAt: null,
            createdAt: now,
          }))
        );
      }

      const updated = await col.findOne({ _id: existing._id });
      res.json({ success: true, data: updated ? serializeRequest(updated, true) : null });
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/donation-requests/:id/feedback (requester, assigned donor, admin, volunteer)
router.get(
  "/:id/feedback",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!ObjectId.isValid(id)) throw badRequest("Invalid donation request ID");

      const request = await collections
        .donationRequests()
        .findOne({ _id: new ObjectId(id), deletedAt: null });
      if (!request) throw notFound("Donation request not found");

      const user = req.user!;
      const isPrivileged = user.role === "admin" || user.role === "volunteer";
      if (
        request.requesterId !== user.id &&
        request.donorId !== user.id &&
        !isPrivileged
      ) {
        throw forbidden("Only the requester, assigned donor, or staff can view feedback");
      }

      const feedback = await collections.feedback().findOne({ requestId: request._id! });
      res.json({
        success: true,
        data: {
          feedback: feedback
            ? {
                id: feedback._id?.toString() ?? "",
                requestId: feedback.requestId.toString(),
                donorId: feedback.donorId,
                rating: feedback.rating,
                message: feedback.message,
                createdAt: feedback.createdAt,
              }
            : null,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

// POST /api/donation-requests/:id/feedback (requester only, after a completed donation)
router.post(
  "/:id/feedback",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!ObjectId.isValid(id)) throw badRequest("Invalid donation request ID");

      const parsed = feedbackSchema.parse(req.body);
      const request = await collections
        .donationRequests()
        .findOne({ _id: new ObjectId(id), deletedAt: null });
      if (!request) throw notFound("Donation request not found");

      const user = req.user!;
      if (request.requesterId !== user.id) {
        throw forbidden("Only the requester can leave feedback for this donation");
      }
      if (request.status !== "done" || !request.donorId) {
        throw conflict("Feedback can only be submitted after the donation is completed");
      }

      const existing = await collections.feedback().findOne({ requestId: request._id! });
      if (existing) {
        throw conflict("Feedback has already been submitted for this donation");
      }

      const now = new Date();
      const feedback: FeedbackDoc = {
        requestId: request._id!,
        requesterId: user.id,
        donorId: request.donorId,
        rating: parsed.rating,
        message: parsed.message ?? "",
        createdAt: now,
      };

      try {
        const inserted = await collections.feedback().insertOne(feedback);
        feedback._id = inserted.insertedId;
      } catch (err) {
        if (err instanceof Error && "code" in err && (err as { code?: number }).code === 11000) {
          throw conflict("Feedback has already been submitted for this donation");
        }
        throw err;
      }

      await collections.notifications().insertOne({
        userId: request.donorId,
        type: "feedback_received",
        title: `You received a ${feedback.rating}-star thank-you`,
        message: `${request.requesterName} rated your donation for ${request.recipientName} ${feedback.rating}/5${
          feedback.message ? `: “${feedback.message.slice(0, 160)}”` : "."
        }`,
        link: `/donation-requests/${request._id!.toString()}`,
        readAt: null,
        createdAt: now,
      });

      res.status(201).json({
        success: true,
        data: {
          feedback: {
            id: feedback._id?.toString() ?? "",
            requestId: feedback.requestId.toString(),
            donorId: feedback.donorId,
            rating: feedback.rating,
            message: feedback.message,
            createdAt: feedback.createdAt,
          },
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/donation-requests/:id/messages (requester, assigned donor; staff read-only moderation)
router.get(
  "/:id/messages",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!ObjectId.isValid(id)) throw badRequest("Invalid donation request ID");

      const request = await collections
        .donationRequests()
        .findOne({ _id: new ObjectId(id), deletedAt: null });
      if (!request) throw notFound("Donation request not found");

      const user = req.user!;
      const isRequester = request.requesterId === user.id;
      const isAssignedDonor = Boolean(request.donorId) && request.donorId === user.id;
      const isStaff = user.role === "admin" || user.role === "volunteer";
      if (!isRequester && !isAssignedDonor && !isStaff) {
        throw forbidden("Only the requester, assigned donor, or staff can view coordination messages");
      }

      const messages = await collections
        .messages()
        .find({ requestId: request._id! })
        .sort({ createdAt: 1 })
        .limit(300)
        .toArray();

      res.json({
        success: true,
        data: {
          messages: messages.map(serializeMessage),
          canSend: (isRequester || isAssignedDonor) && Boolean(request.donorId),
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/donation-requests/:id/messages/stream (Server-Sent Events; same access rules as GET messages)
// Each connection stays open for up to ~20s, pushes new messages within ~1.2s, then closes so
// clients reconnect. Clients also keep a slower poll as a fallback for buffering proxies.
router.get(
  "/:id/messages/stream",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!ObjectId.isValid(id)) throw badRequest("Invalid donation request ID");

      const request = await collections
        .donationRequests()
        .findOne({ _id: new ObjectId(id), deletedAt: null });
      if (!request) throw notFound("Donation request not found");

      const user = req.user!;
      const isRequester = request.requesterId === user.id;
      const isAssignedDonor = Boolean(request.donorId) && request.donorId === user.id;
      const isStaff = user.role === "admin" || user.role === "volunteer";
      if (!isRequester && !isAssignedDonor && !isStaff) {
        throw forbidden("Only the requester, assigned donor, or staff can view coordination messages");
      }

      res.status(200);
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();
      res.write("event: ready\ndata: {}\n\n");

      // Small overlap so a message sent just before the stream opened is not lost; client dedupes by id.
      let lastCreatedAt = new Date(Date.now() - 4000);
      let closed = false;
      const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(": ping\n\n");
      }, 10000);
      req.on("close", () => {
        closed = true;
        clearInterval(heartbeat);
      });

      const deadline = Date.now() + 20000;
      while (!closed && !res.writableEnded && Date.now() < deadline) {
        const fresh = await collections
          .messages()
          .find({ requestId: request._id!, createdAt: { $gt: lastCreatedAt } })
          .sort({ createdAt: 1 })
          .limit(50)
          .toArray();
        for (const doc of fresh) {
          if (doc.createdAt.getTime() > lastCreatedAt.getTime()) lastCreatedAt = doc.createdAt;
          if (!res.writableEnded) {
            res.write(`event: message\ndata: ${JSON.stringify(serializeMessage(doc))}\n\n`);
          }
        }
        if (fresh.length === 0) {
          await new Promise((resolve) => setTimeout(resolve, 1200));
        }
      }
      clearInterval(heartbeat);
      if (!res.writableEnded) res.end();
    } catch (err) {
      next(err);
    }
  }
);

// POST /api/donation-requests/:id/messages (requester or assigned donor only)
router.post(
  "/:id/messages",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = String(req.params.id);
      if (!ObjectId.isValid(id)) throw badRequest("Invalid donation request ID");
      const parsed = messageSchema.parse(req.body);

      const request = await collections
        .donationRequests()
        .findOne({ _id: new ObjectId(id), deletedAt: null });
      if (!request) throw notFound("Donation request not found");

      const user = req.user!;
      const isRequester = request.requesterId === user.id;
      const isAssignedDonor = Boolean(request.donorId) && request.donorId === user.id;
      if (!isRequester && !isAssignedDonor) {
        throw forbidden("Only the requester and the assigned donor can send messages");
      }
      if (!request.donorId) {
        throw conflict("Coordination messages open once a donor claims this request");
      }
      if (request.status !== "inprogress" && request.status !== "done") {
        throw conflict("Messaging is closed for this request");
      }

      const recipientId = isRequester ? request.donorId : request.requesterId;
      const now = new Date();
      const doc: RequestMessageDoc = {
        requestId: request._id!,
        senderId: user.id,
        senderName: user.name,
        senderRole: user.role,
        body: parsed.body,
        createdAt: now,
      };
      const inserted = await collections.messages().insertOne(doc);
      doc._id = inserted.insertedId;

      if (recipientId && recipientId !== user.id) {
        await collections.notifications().insertOne({
          userId: recipientId,
          type: "message_received",
          title: `New message from ${user.name}`,
          message: `${parsed.body.slice(0, 160)}${parsed.body.length > 160 ? "…" : ""}`,
          link: `/donation-requests/${request._id!.toString()}`,
          readAt: null,
          createdAt: now,
        });
      }

      res.status(201).json({ success: true, data: { message: serializeMessage(doc) } });
    } catch (err) {
      next(err);
    }
  }
);

export const donationsRouter = router;
