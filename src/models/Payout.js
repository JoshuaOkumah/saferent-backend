const mongoose = require("mongoose");

// A payout from a landlord's Bachs balance to their bank, as Bachs reported
// it (payout.paid / payout.failed). Used to mark payments paid out and for
// the daily reconciliation.

const payoutSchema = new mongoose.Schema(
  {
    landlord: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
    bachsAccountId: { type: String, required: true, index: true },
    bachsPayoutId: { type: String, required: true, unique: true },
    status: { type: String, enum: ["completed", "failed"], required: true },
    amount: { type: Number, default: null }, // kobo, as Bachs reported it
    fee: { type: Number, default: null },
    failureReason: { type: String, default: null },
    occurredAt: { type: Date, required: true },
  },
  { timestamps: true },
);

module.exports = mongoose.model("Payout", payoutSchema);
