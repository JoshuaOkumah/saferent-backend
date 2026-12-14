const mongoose = require("mongoose");

// One rent instalment paid through a Bachs hosted checkout. Every amount is
// an integer number of kobo. Status changes only in
// src/payments/payment.service.js, through its transition table.

const STATUSES = ["pending", "paid", "paid_out", "failed", "expired", "refunded", "disputed", "dispute_lost"];
const METHODS = ["bank_transfer", "card", "other", "unknown"];

const kobo = { type: Number, default: 0, validate: { validator: Number.isSafeInteger, message: "Amounts are whole kobo" } };

const recoverySchema = new mongoose.Schema(
  {
    debt: { type: mongoose.Schema.Types.ObjectId, ref: "LandlordDebt", required: true },
    amount: { ...kobo, required: true },
    // Shown as a ledger line: "Recovered: refund for Flat 3B, ₦X"
    description: { type: String, required: true },
  },
  { _id: false },
);

const paymentSchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true }, // RS-PAY-2026-000001, sent to Bachs
    lease: { type: mongoose.Schema.Types.ObjectId, ref: "Lease", required: true, index: true },
    tenant: { type: mongoose.Schema.Types.ObjectId, ref: "Tenant", required: true, index: true },
    landlord: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    unit: { type: mongoose.Schema.Types.ObjectId, ref: "Unit", required: true },
    paidBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true }, // the tenant's account

    period: { type: Date, required: true }, // the instalment's due date, UTC midnight
    periodKey: { type: String, required: true }, // "2027-01-01"

    amounts: {
      instalment: kobo,
      commission: kobo,
      tenantFee: kobo,
      total: kobo, // what the tenant pays
      recovered: kobo, // owed by the landlord, taken from this payment
      landlordShare: kobo,
      platformFee: kobo, // commission + tenantFee + recovered
      bachsFee: { type: Number, default: null }, // Bachs's processing fee, from the charge
    },
    recoveries: { type: [recoverySchema], default: [] },

    method: { type: String, enum: METHODS, default: "unknown" },
    allowedMethods: { type: [String], default: [] },
    status: { type: String, enum: STATUSES, default: "pending", index: true },
    statusBeforeDispute: { type: String, enum: [null, "paid", "paid_out"], default: null },

    // Exactly one open checkout per lease and period, and one settled payment:
    // each key is set only while it applies, under a unique sparse index.
    openKey: { type: String, default: undefined },
    settledKey: { type: String, default: undefined },
    // A second payment for a period that was already paid; the admin is alerted.
    duplicateOf: { type: mongoose.Schema.Types.ObjectId, ref: "Payment", default: null },

    landlordAccountId: { type: String, required: true }, // the Bachs account the share goes to
    bachsCheckoutId: { type: String, default: null, index: true },
    checkoutUrl: { type: String, default: null },
    checkoutExpiresAt: { type: Date, default: null },
    bachsChargeId: { type: String, default: null, index: true },
    bachsTransferId: { type: String, default: null },
    bachsPayoutId: { type: String, default: null },

    paidAt: { type: Date, default: null },
    transferredAt: { type: Date, default: null }, // the share reached the landlord's Bachs balance
    paidOutAt: { type: Date, default: null }, // a payout to their bank included it
    expiredAt: { type: Date, default: null },
    failedAt: { type: Date, default: null },
    failureReason: { type: String, default: null },

    refund: {
      status: { type: String, enum: [null, "recovering", "processing", "completed", "failed"], default: null },
      reason: { type: String, default: null },
      requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      requestedAt: { type: Date, default: null },
      bachsRefundId: { type: String, default: null },
      shareRecovered: { type: Boolean, default: false },
      recoveryTransferId: { type: String, default: null },
      owedByLandlord: kobo, // what the landlord owes because their share was already paid out
      completedAt: { type: Date, default: null },
    },
    dispute: {
      bachsDisputeId: { type: String, default: null },
      status: { type: String, default: null },
      openedAt: { type: Date, default: null },
      closedAt: { type: Date, default: null },
    },
  },
  { timestamps: true },
);

paymentSchema.index({ openKey: 1 }, { unique: true, sparse: true });
paymentSchema.index({ settledKey: 1 }, { unique: true, sparse: true });
paymentSchema.index({ lease: 1, periodKey: 1 });
paymentSchema.index({ landlord: 1, status: 1, period: -1 });
paymentSchema.index({ tenant: 1, period: -1 });
paymentSchema.index({ status: 1, createdAt: 1 });

paymentSchema.statics.STATUSES = STATUSES;

module.exports = mongoose.model("Payment", paymentSchema);
