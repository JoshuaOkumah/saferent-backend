const mongoose = require("mongoose");

// A landlord's Bachs connected account and the bank it pays out to. Never
// holds a full account number: only the bank's name for the holder, the bank
// and the last four digits.
//
// status:
//  pending               no usable bank yet, or a new one is being added
//  awaiting_confirmation the bank's name matches; the landlord must confirm it's theirs
//  verified              confirmed; rent can be collected
//  name_mismatch         the bank's name isn't the landlord's; collection blocked, admin alerted
//  disabled              Bachs turned payouts off for the account
//
// payoutSchedule mirrors what RentSafe last set on Bachs: "manual" holds
// payouts, "daily" pays out at 16:00 UTC. Only a verified account past its
// hold is ever switched to "daily".

const payoutAccountSchema = new mongoose.Schema(
  {
    landlord: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    bachsAccountId: { type: String, required: true, unique: true },
    status: {
      type: String,
      enum: ["pending", "awaiting_confirmation", "verified", "name_mismatch", "disabled"],
      default: "pending",
      index: true,
    },
    statusBeforeDisabled: { type: String, default: null },

    // The destination payouts go to (set default on Bachs once confirmed).
    bachsDestinationId: { type: String, default: null },
    // A destination added and checked, waiting for the landlord to confirm.
    pendingDestinationId: { type: String, default: null },
    bankName: { type: String, default: null },
    last4: { type: String, default: null },
    accountName: { type: String, default: null }, // as the bank holds it
    nameCheck: { type: String, enum: [null, "match", "mismatch", "unavailable"], default: null },
    nameCheckedAt: { type: Date, default: null },
    verifiedAt: { type: Date, default: null },

    payoutsHeldUntil: { type: Date, default: null },
    payoutSchedule: { type: String, enum: ["manual", "daily"], default: "manual" },

    // Changing the payout bank: password, then a 6-digit code by email.
    bankChange: {
      codeHash: { type: String, default: null, select: false },
      codeExpiresAt: { type: Date, default: null, select: false },
      attempts: { type: Number, default: 0, select: false },
      authorizedAt: { type: Date, default: null },
    },
  },
  { timestamps: true },
);

payoutAccountSchema.index({ status: 1, payoutSchedule: 1, payoutsHeldUntil: 1 });

module.exports = mongoose.model("PayoutAccount", payoutAccountSchema);
