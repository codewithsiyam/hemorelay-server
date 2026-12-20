import { Router, type NextFunction, type Request, type Response } from "express";
import { env } from "../../config/env.js";
import { collections } from "../../database/mongodb.js";
import { requireAuth, requireRoles } from "../../middlewares/auth.js";
import { BLOOD_GROUPS, DISTRICTS, type BloodGroup } from "../../shared/data/bangladesh.js";
import { getCompatibleDonorGroups } from "../../shared/data/bloodCompatibility.js";
import { badRequest } from "../../shared/errors/AppError.js";
import { parsePositiveInt } from "../../shared/utils/http.js";

const router = Router();

// GET /api/donors/search?bloodGroup=&district=&upazila=
// Public endpoint returning safe fields only for active, available donors
router.get("/donors/search", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const bloodGroup = typeof req.query.bloodGroup === "string" ? req.query.bloodGroup.trim() : "";
    const district = typeof req.query.district === "string" ? req.query.district.trim() : "";
    const upazila = typeof req.query.upazila === "string" ? req.query.upazila.trim() : "";
    const includeCompatible = req.query.includeCompatible === "true";
    const availableNow = req.query.availableNow === "true";

    if (!bloodGroup && !district && !upazila) {
      throw badRequest("Provide at least one search filter (bloodGroup, district, or upazila)");
    }

    if (bloodGroup && !(BLOOD_GROUPS as readonly string[]).includes(bloodGroup)) {
      throw badRequest("Invalid blood group");
    }
    if (district && !(DISTRICTS as readonly string[]).includes(district)) {
      throw badRequest("Invalid district");
    }

    const page = parsePositiveInt(req.query.page, 1, 100000);
    const limit = parsePositiveInt(req.query.limit, 50, 100);

    const filter: Record<string, unknown> = {
      role: "donor",
      status: "active",
      isAvailable: { $ne: false },
    };
    if (bloodGroup) {
      if (includeCompatible) {
        const compatible = getCompatibleDonorGroups(bloodGroup as BloodGroup);
        filter.bloodGroup = { $in: [...compatible] };
      } else {
        filter.bloodGroup = bloodGroup;
      }
    }
    if (district) filter.district = district;
    if (upazila) filter.upazila = upazila;

    if (availableNow) {
      const cutoff = new Date(Date.now() - env.DONATION_COOLDOWN_DAYS * 24 * 60 * 60 * 1000);
      filter.$or = [{ lastDonationDate: null }, { lastDonationDate: { $exists: false } }, { lastDonationDate: { $lte: cutoff } }];
    }

    const [donors, total] = await Promise.all([
      collections
        .users()
        .find(filter)
        .project({
          name: 1,
          avatar: 1,
          image: 1,
          bloodGroup: 1,
          district: 1,
          upazila: 1,
          role: 1,
          isAvailable: 1,
          lastDonationDate: 1,
        })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
      collections.users().countDocuments(filter),
    ]);

    const cutoffMs = Date.now() - env.DONATION_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;
    const mapped = donors
      .map((d) => {
        const inCooldown = d.lastDonationDate
          ? new Date(d.lastDonationDate).getTime() > cutoffMs
          : false;
        return {
          id: d.id ?? d._id?.toString() ?? "",
          name: d.name,
          avatar: d.avatar ?? d.image ?? null,
          bloodGroup: d.bloodGroup,
          district: d.district,
          upazila: d.upazila,
          waitingStatus: inCooldown ? ("in_cooldown" as const) : ("eligible" as const),
          matchType:
            !bloodGroup || d.bloodGroup === bloodGroup
              ? ("exact" as const)
              : ("compatible" as const),
          matchCriteria: [
            bloodGroup
              ? d.bloodGroup === bloodGroup
                ? `Exact Blood Group: ${bloodGroup}`
                : `Compatible Donor (${d.bloodGroup}) for ${bloodGroup}`
              : null,
            district ? `District: ${district}` : null,
            upazila ? `Upazila: ${upazila}` : null,
          ].filter(Boolean),
        };
      })
      .sort((a, b) => (a.matchType === b.matchType ? 0 : a.matchType === "exact" ? -1 : 1));

    res.json({
      success: true,
      data: {
        items: mapped,
        total,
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

// GET /api/public/stats (real DB counts only)
router.get("/public/stats", async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const [totalDonors, pendingRequests, completedDonations] = await Promise.all([
      collections.users().countDocuments({ role: "donor", status: "active" }),
      collections.donationRequests().countDocuments({ status: "pending", deletedAt: null }),
      collections.donationRequests().countDocuments({ status: "done", deletedAt: null }),
    ]);

    res.json({
      success: true,
      data: {
        totalDonors,
        pendingRequests,
        completedDonations,
      },
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/dashboard/summary (Admin & Volunteer overview)
router.get(
  "/dashboard/summary",
  requireAuth,
  requireRoles("admin", "volunteer"),
  async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const [totalDonors, totalRequests, fundingAgg, statusAgg, bloodGroupAgg] = await Promise.all([
        collections.users().countDocuments({ role: "donor" }),
        collections.donationRequests().countDocuments({ deletedAt: null }),
        collections
          .fundings()
          .aggregate<{ totalPoisha: number }>([
            { $match: { status: "paid" } },
            { $group: { _id: null, totalPoisha: { $sum: "$amountPoisha" } } },
          ])
          .toArray(),
        collections
          .donationRequests()
          .aggregate<{ _id: string; count: number }>([
            { $match: { deletedAt: null } },
            { $group: { _id: "$status", count: { $sum: 1 } } },
          ])
          .toArray(),
        collections
          .donationRequests()
          .aggregate<{ _id: string; count: number }>([
            { $match: { deletedAt: null } },
            { $group: { _id: "$bloodGroup", count: { $sum: 1 } } },
            { $sort: { count: -1 } },
          ])
          .toArray(),
      ]);

      const totalFundingPoisha = fundingAgg[0]?.totalPoisha ?? 0;
      const statusCounts = {
        pending: 0,
        inprogress: 0,
        done: 0,
        canceled: 0,
      };
      for (const row of statusAgg) {
        if (row._id in statusCounts) {
          statusCounts[row._id as keyof typeof statusCounts] = row.count;
        }
      }

      const bloodGroupDemand = BLOOD_GROUPS.map((bg) => ({
        bloodGroup: bg,
        count: bloodGroupAgg.find((r) => r._id === bg)?.count ?? 0,
      }));

      res.json({
        success: true,
        data: {
          totalDonors,
          totalFundingPoisha,
          totalFundingBdt: Math.round(totalFundingPoisha) / 100,
          totalRequests,
          statusCounts,
          bloodGroupDemand,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

// GET /api/dashboard/donation-trends?period=daily|weekly|monthly
router.get(
  "/dashboard/donation-trends",
  requireAuth,
  requireRoles("admin", "volunteer"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const period =
        req.query.period === "weekly" || req.query.period === "monthly"
          ? req.query.period
          : "daily";

      const format =
        period === "daily" ? "%Y-%m-%d" : period === "weekly" ? "%Y-W%V" : "%Y-%m";

      const since = new Date();
      if (period === "daily") since.setDate(since.getDate() - 14);
      else if (period === "weekly") since.setDate(since.getDate() - 84);
      else since.setMonth(since.getMonth() - 12);

      const agg = await collections
        .donationRequests()
        .aggregate<{ _id: string; total: number; completed: number }>([
          { $match: { deletedAt: null, createdAt: { $gte: since } } },
          {
            $group: {
              _id: { $dateToString: { format, date: "$createdAt" } },
              total: { $sum: 1 },
              completed: {
                $sum: { $cond: [{ $eq: ["$status", "done"] }, 1, 0] },
              },
            },
          },
          { $sort: { _id: 1 } },
        ])
        .toArray();

      res.json({
        success: true,
        data: {
          period,
          series: agg.map((row) => ({
            label: row._id,
            total: row.total,
            completed: row.completed,
          })),
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

export const donorsRouter = router;
