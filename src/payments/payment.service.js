// Rent payments. The ONLY place a payment's status changes, and only along
// TRANSITIONS; a late or repeated event can never move a payment backwards.
// Every change is written to PaymentAudit in the same transaction.

const mongoose = require("mongoose");
const Payment = require("../models/Payment");
const PayoutAccount = require("../models/PayoutAccount");
const LandlordDebt = require("../models/LandlordDebt");
const Payout = require("../models/Payout");
const RentalAgreement = require("../models/RentalAgreement");
const User = require("../models/User");
const ApiError = require("../utils/ApiError");
const { nextSequence } = require("../utils/counter");
const { findLeaseForUser } = require("../services/lease.service");
const { instalmentAmount } = require("../utils/rent");
const provider = require("./providers/bachs.provider");
const { paymentsConfig } = require("./config");
const { computeFees } = require("./fees");
const { nairaToKobo, majorToKobo, formatNaira } = require("./money");
const { parsePeriod, periodKey, isDueDate } = require("./schedule");
const { recordPaymentAudit } = require("./audit");
const notify = require("./notify");

// ─── States ───────────────────────────────────────────────────────────────────

const TRANSITIONS = Object.freeze({
  pending: ["paid", "failed", "expired"],
  // Money that arrives after a checkout lapsed is still the tenant's rent.
  failed: ["paid"],
  expired: ["paid"],
  paid: ["paid_out", "refunded", "disputed"],
  paid_out: ["refunded", "disputed"],
  // A won dispute returns to the state before it (checked against statusBeforeDispute).
  disputed: ["paid", "paid_out", "dispute_lost"],
  refunded: [],
  dispute_lost: [],
});
const MONEY_RECEIVED = ["paid", "paid_out", "disputed"];
const CARD_LIMIT_KOBO = 50_000_000; // ₦500,000
const REUSE_MARGIN_MS = 5 * 60 * 1000;

const canMove = (from, to) => (TRANSITIONS[from] || []).includes(to);

const withTransaction = async (fn) => {
  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      result = await fn(session);
    });
  } finally {
    await session.endSession();
  }
  return result;
};

/**
 * Move a payment from its current status to `to`, if the table allows it and
 * nobody moved it first. Returns the updated payment, or null (no change).
 */
const transition = async (payment, to, { set = {}, unset = {}, event, ctx, session, metadata = {}, amount = null }) => {
  const from = payment.status;
  if (!canMove(from, to)) return null;
  const update = { $set: { status: to, ...set } };
  if (Object.keys(unset).length) update.$unset = unset;
  const updated = await Payment.findOneAndUpdate({ _id: payment._id, status: from }, update, { new: true, session });
  if (!updated) return null;
  await recordPaymentAudit(
    { event, payment: payment._id, landlord: payment.landlord, before: { status: from }, after: { status: to }, amount, metadata },
    ctx,
    session,
  );
  return updated;
};

// ─── Debts (recovered from later payments) ───────────────────────────────────

/** Reserve up to `wanted` kobo of the landlord's open debts, oldest first. */
const reserveRecoveries = async (landlordId, wanted, session) => {
  const recoveries = [];
  let left = wanted;
  const debts = await LandlordDebt.find({ landlord: landlordId, status: "open" }).sort({ createdAt: 1 }).session(session);
  for (const debt of debts) {
    if (left <= 0) break;
    const take = Math.min(left, debt.remaining - debt.reserved);
    if (take <= 0) continue;
    const ok = await LandlordDebt.updateOne(
      { _id: debt._id, $expr: { $gte: [{ $subtract: ["$remaining", "$reserved"] }, take] } },
      { $inc: { reserved: take } },
      { session },
    );
    if (ok.modifiedCount !== 1) continue;
    recoveries.push({ debt: debt._id, amount: take, description: debt.description });
    left -= take;
  }
  return recoveries;
};

const availableDebt = async (landlordId, session) => {
  const debts = await LandlordDebt.find({ landlord: landlordId, status: "open" }).session(session);
  return debts.reduce((sum, d) => sum + Math.max(0, d.remaining - d.reserved), 0);
};

const releaseRecoveries = async (payment, session) => {
  for (const r of payment.recoveries || []) {
    await LandlordDebt.updateOne({ _id: r.debt }, { $inc: { reserved: -r.amount } }, { session });
  }
};

/**
 * A paid payment took its recoveries: reduce the debts. `reserved` is false
 * when the payment had lapsed first (its reservation was already released).
 */
const settleRecoveries = async (payment, session, { reserved = true } = {}) => {
  for (const r of payment.recoveries || []) {
    const debt = await LandlordDebt.findOneAndUpdate(
      { _id: r.debt },
      { $inc: reserved ? { reserved: -r.amount, remaining: -r.amount } : { remaining: -r.amount } },
      { new: true, session },
    );
    if (debt && debt.remaining <= 0 && debt.status === "open") {
      await LandlordDebt.updateOne({ _id: debt._id }, { $set: { status: "settled", settledAt: new Date() } }, { session });
    }
  }
};

/** A refunded or lost payment gives back what it had recovered: those debts are owed again. */
const reopenRecoveries = async (payment, session) => {
  for (const r of payment.recoveries || []) {
    await LandlordDebt.updateOne(
      { _id: r.debt },
      { $inc: { remaining: r.amount }, $set: { status: "open", settledAt: null } },
      { session },
    );
  }
};

const placeLabel = async (payment, session) => {
  const p = await Payment.findById(payment._id)
    .populate({ path: "unit", select: "unitNumber" })
    .populate({ path: "lease", select: "property", populate: { path: "property", select: "name" } })
    .session(session);
  const unit = p && p.unit && p.unit.unitNumber;
  const property = p && p.lease && p.lease.property && p.lease.property.name;
  return [unit, property].filter(Boolean).join(", ") || "a unit";
};

const recordDebt = async (payment, reason, amount, ctx, session) => {
  if (amount <= 0) return null;
  const label = await placeLabel(payment, session);
  const description = `${reason === "refund" ? "refund" : "lost dispute"} for ${label}`;
  try {
    const [debt] = await LandlordDebt.create(
      [{ landlord: payment.landlord, sourcePayment: payment._id, reason, description, amount, remaining: amount }],
      { session },
    );
    await recordPaymentAudit(
      { event: "LANDLORD_DEBT_RECORDED", payment: payment._id, landlord: payment.landlord, amount, metadata: { reason, description } },
      ctx,
      session,
    );
    return debt;
  } catch (err) {
    if (err.code === 11000) return null; // already recorded
    throw err;
  }
};

// ─── Views ────────────────────────────────────────────────────────────────────

/** A payment as the API shows it; `role` decides what's visible. */
// Names for the landlord's ledger, when the payment was read through
// withNames(); a bare id otherwise (null for the property).
const isDoc = (v) => Boolean(v && typeof v === "object" && v._id && !(v instanceof mongoose.Types.ObjectId));
const tenantRef = (t) => (isDoc(t) ? { _id: t._id, firstName: t.firstName, lastName: t.lastName } : t);
const unitRef = (u) => (isDoc(u) ? { _id: u._id, unitNumber: u.unitNumber } : u);
const propertyRef = (lease) => (isDoc(lease) && isDoc(lease.property) ? { _id: lease.property._id, name: lease.property.name } : null);

/** Populate what the landlord and admin views name: tenant, unit and the lease's property. */
const withNames = (docs) =>
  Payment.populate(docs, [
    { path: "tenant", select: "firstName lastName" },
    { path: "unit", select: "unitNumber" },
    { path: "lease", select: "property", populate: { path: "property", select: "name" } },
  ]);

const viewOf = (payment, role) => {
  const a = payment.amounts || {};
  const base = {
    _id: payment._id,
    reference: payment.reference,
    lease: payment.lease && payment.lease._id ? payment.lease._id : payment.lease,
    period: payment.periodKey,
    status: payment.status,
    method: payment.method,
    // Kept for clients that read naira: the rent instalment, and its period's year.
    amount: a.instalment / 100,
    year: payment.period ? payment.period.getUTCFullYear() : null,
    paidAt: payment.paidAt,
    createdAt: payment.createdAt,
  };
  if (payment.status === "pending" && payment.checkoutUrl && payment.checkoutExpiresAt > new Date()) {
    base.checkoutUrl = payment.checkoutUrl;
    base.checkoutExpiresAt = payment.checkoutExpiresAt;
  }
  if (role === "tenant") {
    return { ...base, amounts: { instalment: a.instalment, serviceFee: a.tenantFee, total: a.total } };
  }
  return {
    ...base,
    tenant: tenantRef(payment.tenant),
    unit: unitRef(payment.unit),
    property: propertyRef(payment.lease),
    paidOutAt: payment.paidOutAt,
    amounts: {
      instalment: a.instalment,
      commission: a.commission,
      recovered: a.recovered,
      landlordShare: a.landlordShare,
      ...(role === "admin" ? { tenantFee: a.tenantFee, total: a.total, platformFee: a.platformFee, bachsFee: a.bachsFee } : {}),
    },
    recoveries: (payment.recoveries || []).map((r) => ({ description: r.description, amount: r.amount })),
    refund:
      payment.refund && payment.refund.status ? { status: payment.refund.status, owedByLandlord: payment.refund.owedByLandlord } : null,
  };
};

// ─── Access ──────────────────────────────────────────────────────────────────

/** The payment if the user is its tenant, its landlord or an admin; else null (→ 404). */
const findPaymentForUser = async (paymentId, user) => {
  if (!mongoose.isValidObjectId(paymentId)) return null;
  if (user.role === "admin") return Payment.findById(paymentId);
  if (user.role === "landlord") return Payment.findOne({ _id: paymentId, landlord: user.id });
  if (user.role === "tenant") {
    const account = await User.findById(user.id).select("tenantProfile");
    if (!account || !account.tenantProfile) return null;
    return Payment.findOne({ _id: paymentId, tenant: account.tenantProfile });
  }
  return null;
};

const listPayments = async (user, query) => {
  const filter = {};
  if (user.role === "landlord") filter.landlord = user.id;
  else if (user.role === "tenant") {
    const account = await User.findById(user.id).select("tenantProfile");
    if (!account || !account.tenantProfile) return { items: [], total: 0, page: 1, limit: 10 };
    filter.tenant = account.tenantProfile;
  }
  if (query.status) {
    const wanted = String(query.status)
      .split(",")
      .map((s) => s.trim());
    // "paid" means the money was received: paid, or paid and since paid out.
    const statuses = [...new Set(wanted.flatMap((s) => (s === "paid" ? ["paid", "paid_out"] : [s])))].filter((s) =>
      Payment.STATUSES.includes(s),
    );
    filter.status = { $in: statuses };
  }
  if (query.year && /^\d{4}$/.test(String(query.year))) {
    const y = Number(query.year);
    filter.period = { $gte: new Date(Date.UTC(y, 0, 1)), $lt: new Date(Date.UTC(y + 1, 0, 1)) };
  }
  if (query.lease && mongoose.isValidObjectId(query.lease)) filter.lease = query.lease;
  // Payments made through the new flow only (older test records lack these).
  filter.periodKey = { $exists: true };

  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 10));
  const [items, total] = await Promise.all([
    Payment.find(filter)
      .sort({ period: -1, createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    Payment.countDocuments(filter),
  ]);
  if (user.role !== "tenant") await withNames(items);
  return { items: items.map((p) => viewOf(p, user.role)), total, page, limit };
};

// ─── Checkout ────────────────────────────────────────────────────────────────

const leaseIsPayable = async (lease) => {
  if (lease.status === "Active") return true;
  if (lease.status !== "Pending") return false;
  const agreement = await RentalAgreement.findOne({ lease: lease._id }).select("isLocked");
  return Boolean(agreement && agreement.isLocked); // both have signed
};

const nextReference = async () => {
  const year = new Date().getUTCFullYear();
  const seq = await nextSequence(`payment-${year}`);
  return `RS-PAY-${year}-${String(seq).padStart(6, "0")}`;
};

const methodsFor = (totalKobo) => {
  const methods = ["NGN_BANK_TRANSFER"];
  if (paymentsConfig().cardsEnabled && totalKobo <= CARD_LIMIT_KOBO) methods.push("NGN_CARD");
  return methods;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * POST /api/payments/checkout. The body names only the lease and the period:
 * every amount is computed here, from the lease. Reuses an open checkout for
 * the same period instead of making a second one.
 */
const createCheckout = async (user, { leaseId, period }, ctx) => {
  const due = parsePeriod(period);
  if (!due) throw new ApiError(400, "period must be a date like 2027-01-01");

  const lease = user.role === "tenant" ? await findLeaseForUser(leaseId, user, { allowAdmin: false }) : null;
  if (!lease) throw new ApiError(404, "Lease not found");
  if (!(await leaseIsPayable(lease))) throw new ApiError(409, "This lease isn't active yet, so rent can't be paid on it.");
  if (!isDueDate(lease, due)) throw new ApiError(400, "That isn't a rent due date on this lease.");

  const payout = await PayoutAccount.findOne({ landlord: lease.landlord });
  if (!payout || payout.status !== "verified") {
    throw new ApiError(409, "Your landlord hasn't finished setting up how they're paid, so rent can't be paid through RentSafe yet.");
  }

  const key = `${lease._id}:${periodKey(due)}`;
  if (await Payment.exists({ settledKey: key })) throw new ApiError(409, "This rent has already been paid.");

  // An open checkout for this period: reuse it while it has time left.
  const open = await waitForOpenCheckout(key);
  if (open) {
    if (open.checkoutUrl && open.checkoutExpiresAt && open.checkoutExpiresAt.getTime() > Date.now() + REUSE_MARGIN_MS) {
      return { payment: open, reused: true };
    }
    const outcome = await recheckPending(open, { actorRole: "system" });
    if (outcome === "paid") throw new ApiError(409, "This rent has already been paid.");
    if (outcome === "still_open") throw new ApiError(409, "A payment for this rent is still in progress. Try again in a few minutes.");
  }

  const user_ = await User.findById(user.id).select("name email tenantProfile");
  const instalment = nairaToKobo(instalmentAmount(lease));
  const reference = await nextReference();

  let payment;
  try {
    payment = await withTransaction(async (session) => {
      const owed = await availableDebt(lease.landlord, session);
      const draft = computeFees(instalment, { owedKobo: owed });
      const recoveries = draft.recovered > 0 ? await reserveRecoveries(lease.landlord, draft.recovered, session) : [];
      const recovered = recoveries.reduce((s, r) => s + r.amount, 0);
      const fees = computeFees(instalment, { owedKobo: recovered });
      const [created] = await Payment.create(
        [
          {
            reference,
            lease: lease._id,
            tenant: lease.tenant,
            landlord: lease.landlord,
            unit: lease.unit,
            paidBy: user.id,
            period: due,
            periodKey: periodKey(due),
            amounts: { ...fees, bachsFee: null },
            recoveries,
            allowedMethods: methodsFor(fees.total),
            status: "pending",
            openKey: key,
            landlordAccountId: payout.bachsAccountId,
          },
        ],
        { session },
      );
      await recordPaymentAudit(
        {
          event: "PAYMENT_CREATED",
          payment: created._id,
          landlord: lease.landlord,
          after: { status: "pending", amounts: fees },
          amount: fees.total,
          metadata: { period: periodKey(due), recoveries: recoveries.map((r) => ({ debt: r.debt, amount: r.amount })) },
        },
        ctx,
        session,
      );
      return created;
    });
  } catch (err) {
    if (err.code === 11000) {
      // A parallel request opened it first: hand back that one.
      const other = await waitForOpenCheckout(key);
      if (other && other.checkoutUrl) return { payment: other, reused: true };
      throw new ApiError(409, "A payment for this rent is being prepared. Try again in a moment.");
    }
    throw err;
  }

  const base = paymentsConfig().returnUrl;
  let checkout;
  try {
    checkout = await provider.createCheckout({
      paymentId: payment._id,
      reference,
      totalKobo: payment.amounts.total,
      platformFeeKobo: payment.amounts.platformFee,
      destinationAccountId: payment.landlordAccountId,
      paymentMethodTypes: payment.allowedMethods,
      customer: { email: user_.email, name: user_.name },
      successUrl: `${base}/home/payments/return?payment=${payment._id}`,
      cancelUrl: `${base}/home/payments?cancelled=${payment._id}`,
      idempotencyKey: `rentsafe-checkout-${payment._id}`,
    });
  } catch (err) {
    await withTransaction(async (session) => {
      const moved = await transition(payment, "failed", {
        set: { failedAt: new Date(), failureReason: "checkout_not_created" },
        unset: { openKey: "" },
        event: "CHECKOUT_FAILED",
        ctx,
        session,
        metadata: { error: err.message },
      });
      if (moved) await releaseRecoveries(payment, session);
    });
    throw new ApiError(502, "The payment page couldn't be opened. Try again in a minute.");
  }

  const ready = await Payment.findOneAndUpdate(
    { _id: payment._id, status: "pending" },
    { $set: { bachsCheckoutId: checkout.checkoutId, checkoutUrl: checkout.checkoutUrl, checkoutExpiresAt: checkout.expiresAt } },
    { new: true },
  );
  await recordPaymentAudit(
    {
      event: "CHECKOUT_CREATED",
      payment: payment._id,
      landlord: payment.landlord,
      metadata: { checkoutId: checkout.checkoutId, methods: payment.allowedMethods },
    },
    ctx,
  );
  return { payment: ready || payment, reused: false };
};

/** The open payment for a lease and period, waiting briefly if a parallel request is still creating its checkout. */
const waitForOpenCheckout = async (key) => {
  for (let i = 0; i < 10; i++) {
    const open = await Payment.findOne({ openKey: key });
    if (!open || open.checkoutUrl || open.status !== "pending") return open;
    if (Date.now() - open.createdAt.getTime() > 30_000) return open; // stuck: let recheck handle it
    await sleep(500);
  }
  return Payment.findOne({ openKey: key });
};

// ─── Confirming a payment ────────────────────────────────────────────────────

/**
 * Check a charge Bachs reports against our payment. Returns a list of
 * problems (empty when it matches). The destination account isn't on the
 * charge; it's checked when the transfer is created.
 */
const chargeProblems = (payment, charge, checkoutPlatformFee) => {
  const problems = [];
  const a = payment.amounts;
  if (!["succeeded", "accepted"].includes(charge.status)) problems.push(`status ${charge.status}`);
  if (charge.currency !== "NGN") problems.push(`currency ${charge.currency}`);
  if (charge.amount !== a.total) problems.push("amount");
  if (charge.amountPaid !== null && charge.amountPaid !== a.total) problems.push("amount paid");
  const platformFee = charge.platformFee !== null ? charge.platformFee : checkoutPlatformFee;
  if (platformFee !== a.platformFee) problems.push("platform fee");
  if (charge.destinationAmount !== null && charge.destinationAmount !== a.landlordShare) problems.push("landlord share");
  if (charge.checkoutId !== payment.bachsCheckoutId) problems.push("checkout");
  if (charge.reference !== payment.reference) problems.push("reference");
  if (String(charge.paymentId) !== String(payment._id)) problems.push("payment id");
  return problems;
};

/**
 * Mark a payment paid after re-reading its charge from Bachs. Returns
 * "paid", "already", or "rejected: …". Never trusts a webhook payload alone.
 */
const confirmPaid = async (payment, chargeId, ctx) => {
  if (MONEY_RECEIVED.includes(payment.status) || ["refunded", "dispute_lost"].includes(payment.status)) return "already";
  if (!chargeId) return "rejected: no charge id";

  const charge = await provider.getCharge(chargeId);
  let checkoutPlatformFee = null;
  if (charge.platformFee === null && payment.bachsCheckoutId) {
    checkoutPlatformFee = (await provider.getCheckout(payment.bachsCheckoutId)).platformFee ?? null;
  }
  const problems = chargeProblems(payment, charge, checkoutPlatformFee);
  if (problems.length) {
    await recordPaymentAudit(
      { event: "PAYMENT_VERIFICATION_FAILED", payment: payment._id, landlord: payment.landlord, metadata: { chargeId, problems } },
      ctx,
    );
    await notify.alertAdmins("Payment didn't match", [
      `Payment ${payment.reference}: Bachs charge ${chargeId} doesn't match (${problems.join(", ")}).`,
      "It was not marked paid. Check it in the Bachs dashboard.",
    ]);
    return `rejected: ${problems.join(", ")}`;
  }

  const key = `${payment.lease}:${payment.periodKey}`;
  return withTransaction(async (session) => {
    const fresh = await Payment.findById(payment._id).session(session);
    if (!canMove(fresh.status, "paid")) return "already";
    const other = await Payment.findOne({ settledKey: key, _id: { $ne: fresh._id } }).session(session);
    const moved = await transition(fresh, "paid", {
      set: {
        paidAt: new Date(),
        bachsChargeId: charge.chargeId,
        method: charge.method || "unknown",
        "amounts.bachsFee": charge.bachsFee,
        ...(other ? { duplicateOf: other._id } : { settledKey: key }),
      },
      unset: { openKey: "" },
      event: "PAYMENT_PAID",
      ctx,
      session,
      amount: fresh.amounts.total,
      metadata: { chargeId: charge.chargeId, method: charge.method, bachsFee: charge.bachsFee, duplicateOf: other ? other._id : null },
    });
    if (!moved) return "already";
    await settleRecoveries(fresh, session, { reserved: fresh.status === "pending" });
    if (other) {
      await notify.alertAdmins("Rent paid twice", [
        `Payment ${fresh.reference} paid a period that ${other.reference} had already paid. Refund one of them.`,
      ]);
    }
    return "paid";
  });
};

/** Lapse a pending payment: no checkout, or Bachs says it expired. */
const expire = async (payment, ctx, reason) =>
  withTransaction(async (session) => {
    const fresh = await Payment.findById(payment._id).session(session);
    const moved = await transition(fresh, "expired", {
      set: { expiredAt: new Date() },
      unset: { openKey: "" },
      event: "PAYMENT_EXPIRED",
      ctx,
      session,
      metadata: { reason },
    });
    if (moved) await releaseRecoveries(fresh, session);
    return moved ? "expired" : "unchanged";
  });

/**
 * Ask Bachs where a pending payment stands (a missed webhook, or reuse).
 * Returns "paid", "expired", "still_open" or a rejection.
 */
const recheckPending = async (payment, ctx) => {
  if (payment.status !== "pending") return "unchanged";
  if (!payment.bachsCheckoutId) {
    // Its checkout was never created (or not yet): give up after a while.
    if (Date.now() - payment.createdAt.getTime() > 10 * 60 * 1000) return expire(payment, ctx, "no checkout");
    return "still_open";
  }
  const checkout = await provider.getCheckout(payment.bachsCheckoutId);
  if (checkout.paymentStatus === "paid" && checkout.chargeId) return confirmPaid(payment, checkout.chargeId, ctx);
  if (checkout.status === "expired" || (checkout.expiresAt && checkout.expiresAt < new Date())) {
    return expire(payment, ctx, "checkout expired");
  }
  return "still_open";
};

// ─── Webhook handlers ────────────────────────────────────────────────────────

const findByCheckout = async (paymentId, checkoutId) => {
  if (!mongoose.isValidObjectId(paymentId) || !checkoutId) return null;
  return Payment.findOne({ _id: paymentId, bachsCheckoutId: checkoutId });
};

const onCheckoutCompleted = async (data, ctx) => {
  const payment = await findByCheckout(data.metadata && data.metadata.paymentId, data.checkout_id);
  if (!payment) return "rejected: unknown payment";
  if (data.payment_status !== "paid") return `ignored: payment_status ${data.payment_status}`;
  const charge = data.charge || {};
  return confirmPaid(payment, charge.id || charge.payment_id || charge.charge_id, ctx);
};

const onCheckoutExpired = async (data, ctx) => {
  const payment = await findByCheckout(data.metadata && data.metadata.paymentId, data.checkout_id);
  if (!payment) return "rejected: unknown payment";
  // Confirm with Bachs rather than the payload.
  return recheckPending(payment, ctx);
};

/** Bachs moved the landlord's share into their balance. */
const onTransferCreated = async (data, ctx) => {
  if (data.kind !== "payout" || !data.source_charge_id) return `ignored: ${data.kind || "unknown"} transfer`;
  const payment = await Payment.findOne({ bachsChargeId: data.source_charge_id });
  if (!payment) return "ignored: charge not ours";
  const problems = [];
  if (data.destination !== payment.landlordAccountId) problems.push("destination account");
  if (majorToKobo(data.amount) !== payment.amounts.landlordShare) problems.push("amount");
  if (data.currency && data.currency !== "NGN") problems.push("currency");
  if (problems.length) {
    await recordPaymentAudit(
      {
        event: "TRANSFER_MISMATCH",
        payment: payment._id,
        landlord: payment.landlord,
        metadata: { transferId: data.transfer_id, problems },
      },
      ctx,
    );
    await notify.alertAdmins("Landlord share went to the wrong place", [
      `Payment ${payment.reference}: Bachs transfer ${data.transfer_id} doesn't match (${problems.join(", ")}).`,
      "Investigate before the next payout.",
    ]);
    return `rejected: ${problems.join(", ")}`;
  }
  await Payment.updateOne(
    { _id: payment._id, transferredAt: null },
    { $set: { transferredAt: new Date(), bachsTransferId: data.transfer_id } },
  );
  await recordPaymentAudit(
    {
      event: "SHARE_TRANSFERRED",
      payment: payment._id,
      landlord: payment.landlord,
      amount: payment.amounts.landlordShare,
      metadata: { transferId: data.transfer_id },
    },
    ctx,
  );
  return "recorded";
};

/** A payout reached the landlord's bank: payments whose share landed before it are paid out. */
const onPayoutPaid = async (accountId, data, occurredAt, ctx) => {
  const account = await PayoutAccount.findOne({ bachsAccountId: accountId });
  if (!account) return "ignored: unknown account";
  try {
    await Payout.create({
      landlord: account.landlord,
      bachsAccountId: accountId,
      bachsPayoutId: data.withdrawal_id,
      status: "completed",
      amount: majorToKobo(data.amount),
      fee: majorToKobo(data.withdrawal_fee),
      occurredAt,
    });
  } catch (err) {
    if (err.code !== 11000) throw err;
  }
  const candidates = await Payment.find({
    landlordAccountId: accountId,
    status: "paid",
    "refund.status": null,
    $or: [{ transferredAt: { $ne: null, $lte: occurredAt } }, { transferredAt: null, paidAt: { $lte: occurredAt } }],
  });
  let count = 0;
  for (const p of candidates) {
    const moved = await withTransaction((session) =>
      transition(p, "paid_out", {
        set: { paidOutAt: occurredAt, bachsPayoutId: data.withdrawal_id },
        event: "PAYMENT_PAID_OUT",
        ctx,
        session,
        amount: p.amounts.landlordShare,
        metadata: { payoutId: data.withdrawal_id },
      }),
    );
    if (moved) count += 1;
  }
  return `paid out ${count}`;
};

const onPayoutFailed = async (accountId, data, occurredAt, ctx) => {
  const account = await PayoutAccount.findOne({ bachsAccountId: accountId });
  if (!account) return "ignored: unknown account";
  try {
    await Payout.create({
      landlord: account.landlord,
      bachsAccountId: accountId,
      bachsPayoutId: data.withdrawal_id,
      status: "failed",
      failureReason: data.error || null,
      occurredAt,
    });
  } catch (err) {
    if (err.code !== 11000) throw err;
  }
  await recordPaymentAudit(
    {
      event: "PAYOUT_FAILED",
      payoutAccount: account._id,
      landlord: account.landlord,
      metadata: { payoutId: data.withdrawal_id, reason: data.error || null },
    },
    ctx,
  );
  const landlord = await User.findById(account.landlord).select("email");
  if (landlord) await notify.sendPayoutFailed(landlord.email, data.error);
  await notify.alertAdmins("Payout failed", [
    `A payout to landlord ${account.landlord} failed (payout ${data.withdrawal_id}).`,
    `Reason: ${data.error || "not given"}. The money stays in their Bachs balance.`,
  ]);
  return "recorded";
};

const onRefundEvent = async (type, data, ctx) => {
  const payment = await Payment.findOne({
    $or: [{ "refund.bachsRefundId": data.refund_id }, { bachsChargeId: data.charge_id, "refund.status": { $ne: null } }],
  });
  if (!payment) return "ignored: refund not ours";
  if (type === "refund.created") return "noted";

  if (type === "refund.failed") {
    await Payment.updateOne({ _id: payment._id, "refund.status": "processing" }, { $set: { "refund.status": "failed" } });
    await recordPaymentAudit(
      { event: "REFUND_FAILED", payment: payment._id, landlord: payment.landlord, metadata: { refundId: data.refund_id } },
      ctx,
    );
    await notify.alertAdmins("Refund failed", [
      `The refund of payment ${payment.reference} failed at Bachs.`,
      payment.refund.shareRecovered
        ? "The landlord's share was already taken back and is in RentSafe's balance."
        : "Nothing was taken back from the landlord.",
    ]);
    return "refund failed";
  }

  // refund.paid
  return withTransaction(async (session) => {
    const fresh = await Payment.findById(payment._id).session(session);
    const moved = await transition(fresh, "refunded", {
      set: { "refund.status": "completed", "refund.completedAt": new Date() },
      unset: { settledKey: "" },
      event: "PAYMENT_REFUNDED",
      ctx,
      session,
      amount: fresh.amounts.total,
      metadata: { refundId: data.refund_id },
    });
    if (!moved) return "already";
    await reopenRecoveries(fresh, session);
    if (fresh.refund.owedByLandlord > 0) await recordDebt(fresh, "refund", fresh.refund.owedByLandlord, ctx, session);
    return "refunded";
  });
};

const onDisputeEvent = async (type, data, ctx) => {
  const payment = data.charge_id ? await Payment.findOne({ bachsChargeId: data.charge_id }) : null;
  if (!payment) return "ignored: charge not ours";
  // Confirm the charge is real and ours before acting on the payload.
  const charge = await provider.getCharge(data.charge_id);
  if (charge.reference !== payment.reference) return "rejected: charge doesn't match";

  if (type === "dispute.created") {
    const moved = await withTransaction((session) =>
      transition(payment, "disputed", {
        set: {
          statusBeforeDispute: payment.status,
          "dispute.bachsDisputeId": data.dispute_id,
          "dispute.status": data.status || "open",
          "dispute.openedAt": new Date(),
        },
        event: "PAYMENT_DISPUTED",
        ctx,
        session,
        amount: payment.amounts.total,
        metadata: { disputeId: data.dispute_id, reason: data.reason || null },
      }),
    );
    if (!moved) return "ignored: not disputable";
    const agreement = await RentalAgreement.findOne({ lease: payment.lease }).select("agreementReference");
    await notify.alertAdmins("Rent payment disputed", [
      `Payment ${payment.reference} (${formatNaira(payment.amounts.total)}) is disputed. Bachs dispute ${data.dispute_id}, reason: ${data.reason || "not given"}.`,
      `Respond by ${data.response_deadline_at || "the deadline in the Bachs dashboard"}.`,
      `Evidence: the signed agreement ${agreement ? agreement.agreementReference : "(none)"} and its audit trail (GET /api/agreements/${payment.lease}/evidence), and the receipt (GET /api/payments/${payment._id}/receipt).`,
    ]);
    return "disputed";
  }
  if (type === "dispute.won") {
    const back = payment.statusBeforeDispute;
    if (payment.status !== "disputed" || !back) return "ignored: not disputed";
    const moved = await withTransaction((session) =>
      transition(payment, back, {
        set: { "dispute.status": "won", "dispute.closedAt": new Date(), statusBeforeDispute: null },
        event: "DISPUTE_WON",
        ctx,
        session,
      }),
    );
    return moved ? "won" : "ignored";
  }
  if (type === "dispute.lost") {
    return withTransaction(async (session) => {
      const fresh = await Payment.findById(payment._id).session(session);
      const moved = await transition(fresh, "dispute_lost", {
        set: { "dispute.status": "lost", "dispute.closedAt": new Date() },
        unset: { settledKey: "" },
        event: "DISPUTE_LOST",
        ctx,
        session,
        amount: fresh.amounts.total,
      });
      if (!moved) return "ignored";
      await reopenRecoveries(fresh, session);
      await recordDebt(fresh, "dispute_lost", fresh.amounts.landlordShare, ctx, session);
      return "lost";
    });
  }
  await recordPaymentAudit(
    { event: "DISPUTE_UPDATED", payment: payment._id, landlord: payment.landlord, metadata: { status: data.status } },
    ctx,
  );
  return "noted";
};

// ─── Refunds (admin only) ────────────────────────────────────────────────────

/**
 * Refund a payment in full. If the landlord's share is still in their Bachs
 * balance, take it back first; otherwise RentSafe refunds from its own
 * balance and the landlord owes the share (recovered from later payments).
 * The payment becomes "refunded" when Bachs reports refund.paid.
 */
const refundPayment = async (paymentId, reason, ctx) => {
  if (typeof reason !== "string" || reason.trim().length < 3) throw new ApiError(400, "Give a reason for the refund");
  if (!mongoose.isValidObjectId(paymentId)) throw new ApiError(404, "Payment not found");
  const payment = await Payment.findById(paymentId);
  if (!payment) throw new ApiError(404, "Payment not found");
  if (!["paid", "paid_out"].includes(payment.status)) throw new ApiError(409, `A ${payment.status} payment can't be refunded`);
  if (["recovering", "processing", "completed"].includes(payment.refund.status)) {
    throw new ApiError(409, "This payment is already being refunded");
  }

  const claimed = await Payment.findOneAndUpdate(
    { _id: payment._id, status: payment.status, "refund.status": { $in: [null, "failed"] } },
    {
      $set: {
        "refund.status": "recovering",
        "refund.reason": reason.trim(),
        "refund.requestedBy": ctx.actor,
        "refund.requestedAt": new Date(),
      },
    },
    { new: true },
  );
  if (!claimed) throw new ApiError(409, "This payment changed. Try again.");
  await recordPaymentAudit(
    {
      event: "REFUND_REQUESTED",
      payment: payment._id,
      landlord: payment.landlord,
      before: { status: payment.status },
      amount: payment.amounts.total,
      metadata: { reason: reason.trim() },
    },
    ctx,
  );

  let owed = claimed.refund.owedByLandlord || 0;
  if (claimed.status === "paid" && !claimed.refund.shareRecovered) {
    try {
      const { transferId } = await provider.recoverShare({
        accountId: claimed.landlordAccountId,
        amountKobo: claimed.amounts.landlordShare,
        description: `Refund of ${claimed.reference}`,
        idempotencyKey: `rentsafe-recover-${claimed._id}`,
        metadata: { paymentId: String(claimed._id) },
      });
      await Payment.updateOne(
        { _id: claimed._id },
        { $set: { "refund.shareRecovered": true, "refund.recoveryTransferId": transferId, "refund.owedByLandlord": 0 } },
      );
      owed = 0;
      await recordPaymentAudit(
        {
          event: "SHARE_RECOVERED",
          payment: claimed._id,
          landlord: claimed.landlord,
          amount: claimed.amounts.landlordShare,
          metadata: { transferId },
        },
        ctx,
      );
    } catch (err) {
      if (err.transient) {
        await Payment.updateOne({ _id: claimed._id }, { $set: { "refund.status": "failed" } });
        await recordPaymentAudit(
          {
            event: "SHARE_RECOVERY_FAILED",
            payment: claimed._id,
            landlord: claimed.landlord,
            metadata: { error: err.message, retryable: true },
          },
          ctx,
        );
        throw new ApiError(502, "Bachs didn't answer. Nothing was refunded; try again.");
      }
      // Not in their balance any more (e.g. paid out meanwhile): they owe it.
      owed = claimed.amounts.landlordShare;
      await recordPaymentAudit(
        {
          event: "SHARE_RECOVERY_FAILED",
          payment: claimed._id,
          landlord: claimed.landlord,
          amount: owed,
          metadata: { error: err.message, owedByLandlord: owed },
        },
        ctx,
      );
    }
  } else if (claimed.status === "paid_out") {
    owed = claimed.amounts.landlordShare;
  }

  try {
    const { refundId } = await provider.refund({
      chargeId: claimed.bachsChargeId,
      reference: `${claimed.reference}-R`,
      reason: reason.trim(),
      idempotencyKey: `rentsafe-refund-${claimed._id}`,
    });
    await Payment.updateOne(
      { _id: claimed._id },
      { $set: { "refund.status": "processing", "refund.bachsRefundId": refundId, "refund.owedByLandlord": owed } },
    );
    await recordPaymentAudit(
      {
        event: "REFUND_SUBMITTED",
        payment: claimed._id,
        landlord: claimed.landlord,
        amount: claimed.amounts.total,
        metadata: { refundId, owedByLandlord: owed },
      },
      ctx,
    );
  } catch (err) {
    await Payment.updateOne({ _id: claimed._id }, { $set: { "refund.status": "failed", "refund.owedByLandlord": owed } });
    await recordPaymentAudit(
      { event: "REFUND_FAILED", payment: claimed._id, landlord: claimed.landlord, metadata: { error: err.message } },
      ctx,
    );
    await notify.alertAdmins("Refund not submitted", [
      `Bachs refused the refund of payment ${claimed.reference}: ${err.message}.`,
      owed === 0 && claimed.status === "paid" ? "The landlord's share was taken back and is in RentSafe's balance." : "",
    ]);
    throw new ApiError(502, "Bachs refused the refund. Nothing was refunded to the tenant.");
  }
  return Payment.findById(claimed._id);
};

// ─── What a landlord owes ────────────────────────────────────────────────────

/**
 * A landlord's debts to RentSafe (refunds or lost disputes after their share
 * was paid out), newest first, with what is still owed. Recovered from their
 * next payments; `reserved` is held by open checkouts and still counts as owed.
 */
const debtSummary = async (landlordId) => {
  const debts = await LandlordDebt.find({ landlord: landlordId }).sort({ createdAt: -1 });
  const open = debts.filter((d) => d.status === "open");
  return {
    owed: open.reduce((sum, d) => sum + d.remaining, 0),
    openCount: open.length,
    debts: debts.map((d) => ({
      _id: d._id,
      reason: d.reason,
      description: d.description,
      amount: d.amount,
      recovered: d.amount - d.remaining,
      remaining: d.remaining,
      status: d.status,
      createdAt: d.createdAt,
      settledAt: d.settledAt,
    })),
  };
};

module.exports = {
  debtSummary,
  TRANSITIONS,
  canMove,
  transition,
  viewOf,
  withNames,
  findPaymentForUser,
  listPayments,
  createCheckout,
  confirmPaid,
  recheckPending,
  expire,
  onCheckoutCompleted,
  onCheckoutExpired,
  onTransferCreated,
  onPayoutPaid,
  onPayoutFailed,
  onRefundEvent,
  onDisputeEvent,
  refundPayment,
  chargeProblems,
};
