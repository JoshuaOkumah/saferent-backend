const mongoose = require("mongoose");
const Payment = require("../models/Payment");
const Lease = require("../models/Lease");
const Tenant = require("../models/Tenant");
const User = require("../models/User");
const generateTransactionReference = require("../utils/generateTransactionReference");
const bachsService = require("./bachsService");
const bachsConfig = require("../config/bachs");
const { logActivity } = require("./activityLog.service");
const ApiError = require("../utils/ApiError");
const { instalmentAmount } = require("../utils/rent");

/**
 * RentSafe payment domain.
 *
 * Domain layer owns: payment records, rent periods, amount derivation from the
 * lease, authorization, state transitions and financial side effects.
 * Everything Bachs-specific lives in bachsService.
 *
 * Trust model: the frontend never determines payment status. Status only
 * changes through a signature-verified Bachs webhook, and a transition to
 * `paid` additionally requires the charge to be verified against the Bachs
 * API (see verifySucceededPayment).
 */

// ─── Money rules ──────────────────────────────────────────────────────────────

// Currencies RentSafe can charge. Documented Bachs minimum for NGN is 100.00
// (Create a checkout session → MerchantIntent). Expand only after checking
// GET /v1/currencies/supported on the target Bachs environment.
const SUPPORTED_CURRENCIES = ["NGN"];
const CURRENCY_MINIMUMS = { NGN: 100 };

// ─── State machine ────────────────────────────────────────────────────────────

/**
 * Which internal statuses a webhook-driven transition may start from.
 *
 * A payment can never move backwards: once `paid`, only a refund can change
 * it; once `refunded`, it is terminal. Stale/out-of-order events therefore
 * become no-ops instead of corrupting settled rent.
 */
const ALLOWED_SOURCES = {
  paid: ["pending", "processing"],
  failed: ["pending", "processing"],
  cancelled: ["pending", "processing"],
  expired: ["pending", "processing"],
  refunded: ["paid"],
};

const ACTIVITY_BY_STATUS = {
  paid: "PAYMENT_MADE",
  failed: "PAYMENT_FAILED",
  cancelled: "PAYMENT_CANCELLED",
  expired: "PAYMENT_EXPIRED",
  refunded: "PAYMENT_REFUNDED",
};

// ─── Validation helpers ───────────────────────────────────────────────────────

const computeDueDate = (lease, month, year) => {
  const day = Math.min(lease.rentDueDay || 1, 28);
  return new Date(year, month - 1, day);
};

/**
 * Rent owed for a period. Derived from the lease — the client never supplies
 * an amount. A lease's rentAmount is annual, so a period owes its share
 * (÷12 monthly, ÷2 bi-annually). Isolated so proration/partial
 * payments can be added later.
 */
const computeAmountDue = (lease) => instalmentAmount(lease);

/**
 * Validate the amount/currency RentSafe is about to charge.
 * Throws 400 before anything is persisted or sent to Bachs.
 */
const validateCharge = (amount, currency) => {
  // Throws 400 on non-numbers, negatives and >2 decimal places.
  const wireAmount = bachsService.toBachsAmount(amount);

  if (!SUPPORTED_CURRENCIES.includes(currency)) {
    throw new ApiError(400, `Unsupported currency: ${currency}`);
  }

  const minimum = CURRENCY_MINIMUMS[currency];
  if (Number(wireAmount) < minimum) {
    throw new ApiError(
      400,
      `Amount must be at least ${minimum}.00 ${currency}`,
    );
  }

  return wireAmount;
};

// ─── Payment creation ─────────────────────────────────────────────────────────

/**
 * Create a pending payment for a lease + month/year.
 * One live (non-refunded) payment per lease/month/year — a failed or expired
 * payment is retried through its own checkout, never duplicated.
 */
const createPayment = async ({ leaseId, tenantUserId, month, year }) => {
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new ApiError(400, "Month must be between 1 and 12");
  }
  if (!Number.isInteger(year) || year < 2020 || year > 2100) {
    throw new ApiError(400, "Invalid year");
  }

  const lease = await Lease.findById(leaseId);
  if (!lease) throw new ApiError(404, "Lease not found");

  // Ownership before anything else — a non-member must not learn whether the
  // lease exists or what state it is in.
  const userAccount = await User.findById(tenantUserId);
  if (!userAccount?.tenantProfile) {
    throw new ApiError(403, "Tenant profile not found");
  }
  // Someone else's lease looks the same as one that doesn't exist.
  if (lease.tenant.toString() !== userAccount.tenantProfile.toString()) {
    throw new ApiError(404, "Lease not found");
  }

  if (lease.status !== "Active") {
    throw new ApiError(400, "Payments can only be made on an active lease");
  }

  const existingPayment = await Payment.findOne({
    lease: leaseId,
    month,
    year,
    status: { $ne: "refunded" },
  }).sort({ createdAt: -1 });

  if (existingPayment) {
    throw new ApiError(409, "Payment for this rent period already exists");
  }

  const amount = computeAmountDue(lease);
  const currency = (lease.currency || "NGN").toUpperCase();
  validateCharge(amount, currency);

  const payment = await Payment.create({
    lease: lease._id,
    tenant: lease.tenant,
    landlord: lease.landlord,
    unit: lease.unit,
    amount,
    month,
    year,
    status: "pending",
    transactionReference: generateTransactionReference(),
    currency,
    dueDate: computeDueDate(lease, month, year),
  });

  await logActivity({
    actor: tenantUserId,
    action: "PAYMENT_INITIATED",
    entity: "Payment",
    entityId: payment._id,
    meta: {
      amount: payment.amount,
      currency: payment.currency,
      month,
      year,
      transactionReference: payment.transactionReference,
    },
  });

  return payment;
};

// ─── Checkout initialization ──────────────────────────────────────────────────

/**
 * Create (or reuse) a Bachs checkout session for a payment.
 *
 * Idempotency:
 *  - Bachs `Idempotency-Key` = `rs_{reference}_{attempt}` — a retry of the
 *    same logical attempt returns Bachs' cached response instead of creating
 *    a second session, which covers the "created remotely, response lost"
 *    case documented under Idempotency.
 *  - The attempt counter only advances when an existing session must be
 *    replaced, so retries after a network failure reuse the same key.
 *  - A usable open session is returned as-is, never re-created.
 */
const initializeCheckout = async ({ paymentId, tenantUserId }) => {
  const payment = await Payment.findById(paymentId);
  if (!payment) throw new ApiError(404, "Payment not found");

  const userAccount = await User.findById(tenantUserId);
  if (!userAccount?.tenantProfile) {
    throw new ApiError(403, "Tenant profile not found");
  }
  // Someone else's payment looks the same as one that doesn't exist.
  if (payment.tenant.toString() !== userAccount.tenantProfile.toString()) {
    throw new ApiError(404, "Payment not found");
  }

  if (payment.status === "paid" || payment.status === "refunded") {
    throw new ApiError(400, `Cannot initialize checkout for a payment with status: ${payment.status}`);
  }

  const now = new Date();
  const sessionUsable =
    payment.checkoutId &&
    payment.checkoutUrl &&
    payment.status === "processing" &&
    payment.checkoutExpiresAt &&
    payment.checkoutExpiresAt > now;

  if (sessionUsable) {
    return payment;
  }

  if (payment.checkoutId) {
    // An existing session is unusable (its window lapsed or its charge
    // completed): start a new attempt so Bachs does not serve the cached
    // old session for the new Idempotency-Key.
    payment.checkoutAttempts += 1;
    await payment.save();
  }
  // No existing session: keep the attempt counter — this is a retry of the
  // same logical attempt and must reuse the same Idempotency-Key.

  const tenant = await Tenant.findById(payment.tenant);
  if (!tenant) throw new ApiError(404, "Tenant record not found");

  const idempotencyKey = `rs_${payment.transactionReference}_${payment.checkoutAttempts}`;

  const checkout = await bachsService.createCheckoutSession({
    amount: payment.amount,
    currency: payment.currency,
    reference: payment.transactionReference,
    customerEmail: tenant.email,
    customerName: `${tenant.firstName} ${tenant.lastName}`,
    metadata: {
      paymentId: payment._id.toString(),
      leaseId: payment.lease.toString(),
      tenantId: payment.tenant.toString(),
      month: String(payment.month),
      year: String(payment.year),
    },
    successUrl: `${bachsConfig.clientUrl}/payments/success`,
    cancelUrl: `${bachsConfig.clientUrl}/payments/cancel`,
    expiresInMinutes: 60,
    idempotencyKey,
  });

  payment.checkoutId = checkout.checkoutId;
  payment.checkoutUrl = checkout.checkoutUrl;
  payment.checkoutExpiresAt = checkout.expiresAt;
  payment.status = "processing";
  await payment.save();

  await logActivity({
    actor: tenantUserId,
    action: "PAYMENT_PROCESSING",
    entity: "Payment",
    entityId: payment._id,
    meta: {
      checkoutId: payment.checkoutId,
      transactionReference: payment.transactionReference,
      checkoutAttempts: payment.checkoutAttempts,
    },
  });

  return payment;
};

// ─── Webhook event lookup ─────────────────────────────────────────────────────

/**
 * Locate the payment a Bachs event belongs to.
 * Order matters: metadata first (strongest), then our checkout reference,
 * then the session id, then the charge id (used by refund events, whose
 * `reference` field is the refund's own reference, not ours).
 */
const findPaymentForEvent = async (event) => {
  const data = event.data || {};
  const select = "+processedWebhookEventIds";

  const metaPaymentId = data.metadata && data.metadata.paymentId;
  if (metaPaymentId && mongoose.isValidObjectId(metaPaymentId)) {
    const byMeta = await Payment.findById(metaPaymentId).select(select);
    if (byMeta) return byMeta;
  }

  if (data.reference) {
    const byReference = await Payment.findOne({
      transactionReference: data.reference,
    }).select(select);
    if (byReference) return byReference;
  }

  if (data.checkout_id) {
    const byCheckout = await Payment.findOne({
      checkoutId: data.checkout_id,
    }).select(select);
    if (byCheckout) return byCheckout;
  }

  const chargeRef =
    data.charge_id || (data.charge && data.charge.id) || null;
  if (chargeRef) {
    const byCharge = await Payment.findOne({
      bachsTransactionId: chargeRef,
    }).select(select);
    if (byCharge) return byCharge;
  }

  return null;
};

// ─── Provider verification ────────────────────────────────────────────────────

/**
 * Verify a "money arrived" event against Bachs before we mark anything paid.
 *
 * Checks, in order:
 *  1. the event's own amount/currency match what RentSafe asked for,
 *  2. the charge reported by Bachs (GET /v1/payments/charges/{id}) exists,
 *     carries the expected amount and currency, and is genuinely successful,
 *  3. the charge's metadata points back at this payment (when present).
 *
 * `charge_id` may legitimately be null (documented: test webhooks, legacy
 * records, manual reconciliation) — in that case the signature-authenticated
 * payload itself is the evidence, but the reference must still match.
 *
 * Throws only on transient provider errors (caller returns 500 so Bachs
 * retries). Returns { ok, reason?, source, charge? } otherwise.
 */
const verifySucceededPayment = async ({ payment, event }) => {
  const data = event.data || {};

  if (data.amount !== undefined && !bachsService.amountsEqual(data.amount, payment.amount)) {
    return { ok: false, reason: "event_amount_mismatch" };
  }
  if (
    data.currency !== undefined &&
    String(data.currency).toUpperCase() !== payment.currency.toUpperCase()
  ) {
    return { ok: false, reason: "event_currency_mismatch" };
  }
  if (data.reference && data.reference !== payment.transactionReference) {
    return { ok: false, reason: "reference_mismatch" };
  }

  // collection.* events carry `data.charge_id`; checkout.completed carries
  // the whole charge object instead.
  const chargeId = data.charge_id || (data.charge && data.charge.id) || null;
  if (!chargeId) {
    // Documented null-charge cases: the payload is already authenticated by
    // the HMAC signature and the reference/amount checks above passed.
    return { ok: true, source: "signed_payload" };
  }

  let charge;
  try {
    charge = await bachsService.getCharge(chargeId);
  } catch (err) {
    if (err.isTransient) throw err; // provider/network issue — webhook retries
    if (err.providerStatus === 404) {
      // Deterministic: Bachs has no such charge — never mark paid.
      return { ok: false, reason: "charge_not_found" };
    }
    // Deterministic provider rejection (403/400/…) — retrying will not help.
    return {
      ok: false,
      reason: `charge_lookup_${err.providerStatus || "failed"}`,
    };
  }

  if (!bachsService.amountsEqual(charge.amount, payment.amount)) {
    return { ok: false, reason: "charge_amount_mismatch" };
  }
  if (
    charge.currency !== undefined &&
    String(charge.currency).toUpperCase() !== payment.currency.toUpperCase()
  ) {
    return { ok: false, reason: "charge_currency_mismatch" };
  }

  const chargeStatus = String(charge.status || "").toLowerCase();
  if (!["succeeded", "accepted", "overpaid"].includes(chargeStatus)) {
    return { ok: false, reason: `charge_status_${charge.status}` };
  }

  if (
    charge.metadata &&
    charge.metadata.paymentId &&
    charge.metadata.paymentId !== payment._id.toString()
  ) {
    return { ok: false, reason: "charge_metadata_payment_mismatch" };
  }

  return { ok: true, source: "charge_api", charge };
};

// ─── Webhook event processing ────────────────────────────────────────────────

const paymentMethodFromEvent = (event) => {
  const type = event.data && event.data.payment_method_details
    ? event.data.payment_method_details.type
    : undefined;
  return ["card", "bank_transfer", "wallet"].includes(type) ? type : undefined;
};

/**
 * Apply a Bachs event to a RentSafe payment.
 *
 * Guarantees:
 *  - idempotent: the same event id is applied at most once (checked before
 *    verification and re-checked atomically inside the transaction),
 *  - order-safe: the target status must be reachable from the payment's
 *    current status, so stale events cannot regress a settled payment,
 *  - verified: a transition to `paid` requires provider verification,
 *  - atomic: the payment update and the lease's financial totals commit or
 *    roll back together; the activity log is written after commit.
 *
 * Returns { outcome, reason?, payment } where outcome is one of
 * "applied" | "duplicate" | "ignored" | "rejected".
 */
const processProviderEvent = async ({ event, targetStatus, eventId }) => {
  if (!ALLOWED_SOURCES[targetStatus]) {
    throw new ApiError(400, `Unsupported payment status: ${targetStatus}`);
  }

  const payment = await findPaymentForEvent(event);
  if (!payment) {
    throw new ApiError(404, "Payment not found for this webhook event");
  }

  if (eventId && payment.processedWebhookEventIds.includes(eventId)) {
    return { outcome: "duplicate", payment };
  }

  const allowedSources = ALLOWED_SOURCES[targetStatus];
  if (!allowedSources.includes(payment.status)) {
    return {
      outcome: "ignored",
      reason: `stale_transition_${payment.status}_to_${targetStatus}`,
      payment,
    };
  }

  if (targetStatus === "paid") {
    const verification = await verifySucceededPayment({ payment, event });
    if (!verification.ok) {
      console.error(
        "[Payment] Provider verification failed:",
        verification.reason,
        "event:",
        eventId,
        "payment:",
        payment.transactionReference,
      );
      return { outcome: "rejected", reason: verification.reason, payment };
    }
  }

  const data = event.data || {};
  const eventCheckoutId = data.checkout_id || null;
  const chargeId =
    data.charge_id || (data.charge && data.charge.id) || null;
  const paymentMethod = paymentMethodFromEvent(event);

  const session = await mongoose.startSession();
  let updated = null;

  try {
    await session.withTransaction(async () => {
      const filter = {
        _id: payment._id,
        status: { $in: allowedSources },
      };
      if (eventId) filter.processedWebhookEventIds = { $ne: eventId };
      // Guard against a stale event from a superseded checkout session:
      // the payment must still belong to the session this event names.
      if (eventCheckoutId) {
        filter.$or = [{ checkoutId: eventCheckoutId }, { checkoutId: null }];
      }

      const set = {
        status: targetStatus,
        providerResponse: event,
        webhookProcessedAt: new Date(),
      };
      if (chargeId) set.bachsTransactionId = chargeId;
      if (paymentMethod) set.paymentMethod = paymentMethod;
      if (targetStatus === "paid") set.paidAt = new Date();

      const update = { $set: set };
      if (eventId) {
        update.$push = { processedWebhookEventIds: eventId };
      }

      updated = await Payment.findOneAndUpdate(filter, update, {
        session,
        new: true,
      });

      if (!updated) return;

      if (targetStatus === "paid") {
        await Lease.updateOne(
          { _id: payment.lease },
          {
            $set: { lastPaymentDate: updated.paidAt },
            $inc: { totalPaid: payment.amount },
          },
          { session },
        );
      }
    });
  } finally {
    await session.endSession();
  }

  if (!updated) {
    // Lost the race: another delivery already applied this event, or the
    // status changed between our check and the atomic update.
    return { outcome: "duplicate", payment };
  }

  await logActivity({
    actor: updated.landlord,
    action: ACTIVITY_BY_STATUS[targetStatus],
    entity: "Payment",
    entityId: updated._id,
    meta: {
      amount: updated.amount,
      currency: updated.currency,
      month: updated.month,
      year: updated.year,
      transactionReference: updated.transactionReference,
      eventId: eventId || null,
    },
  });

  return { outcome: "applied", payment: updated };
};

module.exports = {
  createPayment,
  initializeCheckout,
  processProviderEvent,
  findPaymentForEvent,
  verifySucceededPayment,
  computeDueDate,
  computeAmountDue,
  validateCharge,
  ALLOWED_SOURCES,
  SUPPORTED_CURRENCIES,
};
