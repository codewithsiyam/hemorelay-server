import crypto from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import Stripe from "stripe";
import { z } from "zod";
import { env } from "../../config/env.js";
import { collections } from "../../database/mongodb.js";
import { requireActiveUser, requireAuth } from "../../middlewares/auth.js";
import { badRequest, notFound, serviceUnavailable } from "../../shared/errors/AppError.js";
import type { FundingDoc } from "../../shared/types/domain.js";

const router = Router();

const checkoutSchema = z
  .object({
    amountBdt: z.coerce
      .number()
      .min(10, "Minimum donation is 10 BDT")
      .max(500000, "Maximum donation is 500,000 BDT"),
  })
  .strict();

export function isPaymentProviderConfigured(provider = env.PAYMENT_PROVIDER): boolean {
  if (provider === "stripe") {
    return Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET);
  }
  return Boolean(env.SSLCOMMERZ_STORE_ID && env.SSLCOMMERZ_STORE_PASSWORD);
}

function getStripeClient(): Stripe {
  if (!env.STRIPE_SECRET_KEY) {
    throw serviceUnavailable(
      "PAYMENT_NOT_CONFIGURED",
      "Stripe credentials (STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET) are not configured on the server."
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
router.get("/", requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 15));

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
        provider: env.PAYMENT_PROVIDER,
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

// POST /api/funding/checkout (centralized PAYMENT_PROVIDER selector: stripe | sslcommerz)
router.post(
  "/checkout",
  requireAuth,
  requireActiveUser,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { amountBdt } = checkoutSchema.parse(req.body);
      const amountPoisha = Math.round(amountBdt * 100);
      const user = req.user!;
      const provider = env.PAYMENT_PROVIDER;

      if (!isPaymentProviderConfigured(provider)) {
        const missing =
          provider === "stripe"
            ? "STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET"
            : "SSLCOMMERZ_STORE_ID and SSLCOMMERZ_STORE_PASSWORD";
        throw serviceUnavailable(
          "PAYMENT_NOT_CONFIGURED",
          `${provider.toUpperCase()} credentials (${missing}) are not configured on the server.`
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
        provider,
        transactionId,
        providerRef: null,
        status: "pending",
        validationMeta: null,
        createdAt: now,
        paidAt: null,
        updatedAt: now,
      };

      await collections.fundings().insertOne(fundingDoc);

      if (provider === "stripe") {
        const stripe = getStripeClient();
        const session = await stripe.checkout.sessions.create({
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
          // Browser redirect is informational only; webhook marks payment as paid
          success_url: `${env.CLIENT_ORIGIN}/dashboard/funding?payment=pending_verification&tranId=${encodeURIComponent(
            transactionId
          )}`,
          cancel_url: `${env.CLIENT_ORIGIN}/dashboard/funding?payment=canceled&tranId=${encodeURIComponent(
            transactionId
          )}`,
        });

        if (!session.url) {
          throw serviceUnavailable("PAYMENT_INIT_FAILED", "Stripe did not return a checkout URL");
        }

        res.status(201).json({
          success: true,
          data: {
            transactionId,
            gatewayUrl: session.url,
          },
        });
        return;
      }

      // SSLCOMMERZ session initialization
      const baseUrl = env.SSLCOMMERZ_IS_LIVE
        ? "https://securepay.sslcommerz.com"
        : "https://sandbox.sslcommerz.com";

      const params = new URLSearchParams({
        store_id: env.SSLCOMMERZ_STORE_ID,
        store_passwd: env.SSLCOMMERZ_STORE_PASSWORD,
        total_amount: (amountPoisha / 100).toFixed(2),
        currency: "BDT",
        tran_id: transactionId,
        success_url: `${env.API_PUBLIC_URL}/api/funding/sslcommerz/success`,
        fail_url: `${env.API_PUBLIC_URL}/api/funding/sslcommerz/fail`,
        cancel_url: `${env.API_PUBLIC_URL}/api/funding/sslcommerz/cancel`,
        ipn_url: `${env.API_PUBLIC_URL}/api/funding/sslcommerz/ipn`,
        shipping_method: "NO",
        product_name: "HEMORELAY Community Blood Support Fund",
        product_category: "Donation",
        product_profile: "non-physical-goods",
        cus_name: user.name,
        cus_email: user.email,
        cus_add1: `${user.upazila}, ${user.district}`,
        cus_city: user.district,
        cus_country: "Bangladesh",
        cus_phone: env.CONTACT_PHONE,
      });

      const response = await fetch(`${baseUrl}/gwprocess/v4/api.php`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });

      const payload = (await response.json()) as {
        status?: string;
        GatewayPageURL?: string;
        failedreason?: string;
      };

      if (payload.status !== "SUCCESS" || !payload.GatewayPageURL) {
        await collections.fundings().updateOne(
          { transactionId },
          { $set: { status: "failed", updatedAt: new Date() } }
        );
        throw serviceUnavailable(
          "PAYMENT_INIT_FAILED",
          payload.failedreason || "Unable to initialize SSLCOMMERZ payment session"
        );
      }

      res.status(201).json({
        success: true,
        data: {
          transactionId,
          gatewayUrl: payload.GatewayPageURL,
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

    if (event.type === "checkout.session.completed") {
      const session = event.data.object as Stripe.Checkout.Session;
      const tranId = session.metadata?.transactionId;
      if (tranId && session.payment_status === "paid") {
        const now = new Date();
        await collections.fundings().updateOne(
          { transactionId: tranId, status: { $ne: "paid" } },
          {
            $set: {
              status: "paid",
              providerRef: session.id,
              paidAt: now,
              updatedAt: now,
              validationMeta: {
                eventId: event.id,
                paymentStatus: session.payment_status,
                validatedAt: now.toISOString(),
              },
            },
          }
        );
      }
    }

    res.json({ received: true });
  } catch (err) {
    next(err);
  }
});

async function validateAndMarkPaid(tranId: string, valId: string): Promise<boolean> {
  if (!tranId || !valId || !env.SSLCOMMERZ_STORE_ID || !env.SSLCOMMERZ_STORE_PASSWORD) {
    return false;
  }

  const col = collections.fundings();
  const existing = await col.findOne({ transactionId: tranId });
  if (!existing) return false;
  if (existing.status === "paid") return true; // Idempotent

  const baseUrl = env.SSLCOMMERZ_IS_LIVE
    ? "https://securepay.sslcommerz.com"
    : "https://sandbox.sslcommerz.com";

  const validationUrl = `${baseUrl}/validator/api/validationserverAPI.php?val_id=${encodeURIComponent(
    valId
  )}&store_id=${encodeURIComponent(env.SSLCOMMERZ_STORE_ID)}&store_passwd=${encodeURIComponent(
    env.SSLCOMMERZ_STORE_PASSWORD
  )}&format=json`;

  const response = await fetch(validationUrl);
  if (!response.ok) return false;

  const data = (await response.json()) as {
    status?: string;
    tran_id?: string;
    amount?: string;
    currency?: string;
    val_id?: string;
  };

  const expectedAmount = Math.round(existing.amountPoisha);
  const receivedAmount = Math.round(Number(data.amount || 0) * 100);

  if (
    (data.status === "VALID" || data.status === "VALIDATED") &&
    data.tran_id === existing.transactionId &&
    data.currency === "BDT" &&
    receivedAmount === expectedAmount
  ) {
    const now = new Date();
    await col.updateOne(
      { transactionId: tranId, status: { $ne: "paid" } },
      {
        $set: {
          status: "paid",
          providerRef: data.val_id ?? valId,
          paidAt: now,
          updatedAt: now,
          validationMeta: {
            validatedStatus: data.status,
            currency: data.currency,
            validatedAt: now.toISOString(),
          },
        },
      }
    );
    return true;
  }

  return false;
}

// POST /api/funding/sslcommerz/ipn (server-to-server idempotent notification)
router.post("/sslcommerz/ipn", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const tranId = String(req.body?.tran_id ?? "");
    const valId = String(req.body?.val_id ?? "");
    if (!tranId || !valId) throw badRequest("Missing tran_id or val_id");

    const ok = await validateAndMarkPaid(tranId, valId);
    if (!ok) throw notFound("Transaction validation failed");

    res.json({ success: true, data: { transactionId: tranId, status: "paid" } });
  } catch (err) {
    next(err);
  }
});

// POST /api/funding/sslcommerz/success (validates server-side before redirecting)
router.post("/sslcommerz/success", async (req: Request, res: Response) => {
  const tranId = String(req.body?.tran_id ?? "");
  const valId = String(req.body?.val_id ?? "");
  const ok = await validateAndMarkPaid(tranId, valId).catch(() => false);
  const status = ok ? "success" : "unverified";
  res.redirect(
    `${env.CLIENT_ORIGIN}/dashboard/funding?payment=${status}&tranId=${encodeURIComponent(tranId)}`
  );
});

router.post("/sslcommerz/fail", async (req: Request, res: Response) => {
  const tranId = String(req.body?.tran_id ?? "");
  if (tranId) {
    await collections
      .fundings()
      .updateOne(
        { transactionId: tranId, status: "pending" },
        { $set: { status: "failed", updatedAt: new Date() } }
      );
  }
  res.redirect(
    `${env.CLIENT_ORIGIN}/dashboard/funding?payment=failed&tranId=${encodeURIComponent(tranId)}`
  );
});

router.post("/sslcommerz/cancel", async (req: Request, res: Response) => {
  const tranId = String(req.body?.tran_id ?? "");
  if (tranId) {
    await collections
      .fundings()
      .updateOne(
        { transactionId: tranId, status: "pending" },
        { $set: { status: "canceled", updatedAt: new Date() } }
      );
  }
  res.redirect(
    `${env.CLIENT_ORIGIN}/dashboard/funding?payment=canceled&tranId=${encodeURIComponent(tranId)}`
  );
});

export const fundingRouter = router;
