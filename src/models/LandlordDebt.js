const mongoose = require("mongoose");

// Money a landlord owes RentSafe: a refund or lost dispute after their share
// was already paid out. Recovered from their next payments (at most half of
// each share). `reserved` is held by open checkouts that include a recovery,
// so two checkouts can't take the same naira twice.

const landlordDebtSchema = new mongoose.Schema(
  {
    landlord: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    sourcePayment: { type: mongoose.Schema.Types.ObjectId, ref: "Payment", required: true },
    reason: { type: String, enum: ["refund", "dispute_lost"], required: true },
    description: { type: String, required: true }, // "refund for Flat 3B"
    amount: { type: Number, required: true }, // kobo
    remaining: { type: Number, required: true },
    reserved: { type: Number, default: 0 },
    status: { type: String, enum: ["open", "settled"], default: "open", index: true },
    settledAt: { type: Date, default: null },
  },
  { timestamps: true },
);

landlordDebtSchema.index({ sourcePayment: 1, reason: 1 }, { unique: true });

module.exports = mongoose.model("LandlordDebt", landlordDebtSchema);
