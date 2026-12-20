import crypto from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import Stripe from "stripe";
import { z } from "zod";
import { env } from "../../config/env.js";
import { collections } from "../../database/mongodb.js";
import { requireActiveUser, requireAuth } from "../../middlewares/auth.js";
import { badRequest, serviceUnavailable } from "../../shared/errors/AppError.js";
import { parsePositiveInt } from "../../shared/utils/http.js";
import type { FundingDoc } from "../../shared/types/domain.js";

const router = Router();

const checkoutSchema = z
  .object({
    amountBdt: z.coerce
      .number()
      .int("Donation amount must be a whole number of BDT")
      .min(10, "Minimum donation is 10 BDT")
      .max(500000, "Maximum donation is 500,000 BDT"),
  })
  .strict();

export function isPaymentProviderConfigured(): boolean {
  return Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET);
}

function getStripeClient(): Stripe {
  if (!env.STRIPE_SECRET_KEY) {
    throw serviceUnavailable(
      "PAYMENT_NOT_CONFIGURED",
      "Online payments are temporarily unavailable. Please try again later."
    );
  }
  return new Stripe(env.STRIPE_SECRET_KEY);
}

function serializeFunding(doc: FundingDoc) {
  return {
    id: doc._id?.toString() ?? "",
    userId: doc.userId,
    userName: doc.userName,
    amountPoisha: doc.amountPoisha,
    amountBdt: Math.round(doc.amountPoisha) / 100,
    currency: doc.currency,
    provider: doc.provider,
    transactionId: doc.transactionId,
    status: doc.status,
    createdAt: doc.createdAt,
    paidAt: doc.paidAt,
  };
}

// GET /api/funding (private funding table + verified total)
router.get(
  "/",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const page = parsePositiveInt(req.query.page, 1, 100000);
      const limit = parsePositiveInt(req.query.limit, 15, 50);

      const col = collections.fundings();
      const [items, total, paidAgg] = await Promise.all([
        col
          .find({})
          .sort({ createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .toArray(),
        col.countDocuments({}),
        col
          .aggregate<{ totalPoisha: number }>([
            { $match: { status: "paid" } },
            { $group: { _id: null, totalPoisha: { $sum: "$amountPoisha" } } },
          ])
          .toArray(),
      ]);

      const totalVerifiedPoisha = paidAgg[0]?.totalPoisha ?? 0;

      res.json({
        success: true,
        data: {
          items: items.map(serializeFunding),
          totalVerifiedPoisha,
          totalVerifiedBdt: Math.round(totalVerifiedPoisha) / 100,
          paymentConfigured: isPaymentProviderConfigured(),
          provider: "stripe",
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

// POST /api/funding/checkout (Stripe Hosted Checkout)
router.post(
  "/checkout",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { amountBdt } = checkoutSchema.parse(req.body);
      const amountPoisha = Math.round(amountBdt * 100);
      const user = req.user!;

      if (!isPaymentProviderConfigured()) {
        throw serviceUnavailable(
          "PAYMENT_NOT_CONFIGURED",
          "Online payments are temporarily unavailable. Please try again later."
        );
      }

      const transactionId = `HR-${Date.now()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
      const now = new Date();

      const fundingDoc: FundingDoc = {
        userId: user.id,
        userName: user.name,
        userEmail: user.email,
        amountPoisha,
        currency: "BDT",
        provider: "stripe",
        transactionId,
        providerRef: null,
        status: "pending",
        validationMeta: null,
        createdAt: now,
        paidAt: null,
        updatedAt: now,
      };

      await collections.fundings().insertOne(fundingDoc);

      const stripe = getStripeClient();
      let session: Stripe.Checkout.Session;
      try {
        session = await stripe.checkout.sessions.create({
          mode: "payment",
          customer_email: user.email,
          line_items: [
            {
              price_data: {
                currency: "bdt",
                unit_amount: amountPoisha,
                product_data: {
                  name: "HEMORELAY Community Blood Support Fund",
                },
              },
              quantity: 1,
            },
          ],
          metadata: {
            transactionId,
            userId: user.id,
          },
          // Browser redirect is informational only; Stripe webhook marks payment as paid
          success_url: `${env.CLIENT_ORIGIN}/dashboard/funding?payment=pending_verification&tranId=${encodeURIComponent(
            transactionId
          )}`,
          cancel_url: `${env.CLIENT_ORIGIN}/dashboard/funding?payment=canceled&tranId=${encodeURIComponent(
            transactionId
          )}`,
        });
      } catch (stripeError) {
        await collections
          .fundings()
          .updateOne(
            { transactionId, status: "pending" },
            { $set: { status: "failed", updatedAt: new Date() } }
          );
        throw stripeError;
      }

      if (!session.url) {
        await collections
          .fundings()
          .updateOne(
            { transactionId, status: "pending" },
            { $set: { status: "failed", updatedAt: new Date() } }
          );
        throw serviceUnavailable("PAYMENT_INIT_FAILED", "Could not start the checkout session");
      }

      res.status(201).json({
        success: true,
        data: {
          transactionId,
          gatewayUrl: session.url,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

// POST /api/funding/stripe/webhook (cryptographic signature verification + idempotent paid update)
router.post("/stripe/webhook", async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET) {
      throw serviceUnavailable("PAYMENT_NOT_CONFIGURED", "Stripe webhook is not configured");
    }

    const sig = req.headers["stripe-signature"];
    if (typeof sig !== "string" || !Buffer.isBuffer(req.body)) {
      throw badRequest("Missing Stripe signature or raw payload");
    }

    const stripe = getStripeClient();
    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(req.body, sig, env.STRIPE_WEBHOOK_SECRET);
    } catch {
      throw badRequest("Invalid Stripe webhook signature");
    }

    const PAID_EVENTS = new Set([
      "checkout.session.completed",
      "checkout.session.async_payment_succeeded",
    ]);
    const FAILED_EVENTS = new Set([
      "checkout.session.expired",
      "checkout.session.async_payment_failed",
    ]);

    try {
      if (PAID_EVENTS.has(event.type)) {
        const session = event.data.object as Stripe.Checkout.Session;
        // Delayed payment methods complete the session before funds settle.
        if (event.type === "checkout.session.completed" && session.payment_status !== "paid") {
          res.json({ received: true });
          return;
        }
        const tranId = session.metadata?.transactionId;
        const metaUserId = session.metadata?.userId;

        if (!tranId) {
          console.warn("[stripe] paid event without transactionId", event.id);
          res.json({ received: true });
          return;
        }

        const col = collections.fundings();
        const existing = await col.findOne({ transactionId: tranId });

        if (!existing) {
          console.warn("[stripe] paid event for unknown transaction", tranId, event.id);
        } else if (existing.status === "paid") {
          // Idempotent duplicate delivery: already verified and recorded.
        } else if (
          metaUserId &&
          existing.userId !== metaUserId
        ) {
          console.error("[stripe] user mismatch for transaction", tranId, event.id);
        } else if (
          session.amount_total !== existing.amountPoisha ||
          session.currency?.toUpperCase() !== existing.currency
        ) {
          console.error("[stripe] amount/currency mismatch for transaction", tranId, event.id);
        } else {
          const now = new Date();
          await col.updateOne(
            { transactionId: tranId, status: { $ne: "paid" } },
            {
              $set: {
                status: "paid",
                providerRef: session.id,
                paidAt: now,
                updatedAt: now,
                validationMeta: {
                  eventId: event.id,
                  eventType: event.type,
                  paymentStatus: session.payment_status,
                  amountTotal: session.amount_total,
                  currency: session.currency,
                  validatedAt: now.toISOString(),
                },
              },
            }
          );
        }
      } else if (FAILED_EVENTS.has(event.type)) {
        const session = event.data.object as Stripe.Checkout.Session;
        const tranId = session.metadata?.transactionId;
        if (tranId) {
          await collections.fundings().updateOne(
            { transactionId: tranId, status: { $in: ["pending", "failed"] } },
            {
              $set: {
                status: "failed",
                updatedAt: new Date(),
                validationMeta: {
                  eventId: event.id,
                  eventType: event.type,
                  validatedAt: new Date().toISOString(),
                },
              },
            }
          );
        }
      }
    } catch (handlerError) {
      // Return 500 so Stripe retries transient processing failures
      console.error("[stripe] webhook processing failed", event.id, handlerError);
      next(handlerError);
      return;
    }

    res.json({ received: true });
  } catch (err) {
    next(err);
  }
});

export const fundingRouter = router;
