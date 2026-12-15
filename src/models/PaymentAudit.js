const mongoose = require("mongoose");

// Append-only record of every money event: who, when, the state before and
// after, and the IP where a person acted. Like AgreementAudit, records can't
// be changed; unlike it, a failed write here fails the operation, because a
// money change without its audit record must not happen.

const IMMUTABLE = "PaymentAudit records are immutable";

const paymentAuditSchema = new mongoose.Schema(
  {
    eventId: { type: String, required: true, unique: true },
    event: { type: String, required: true, index: true },
    payment: { type: mongoose.Schema.Types.ObjectId, ref: "Payment", default: null, index: true },
    payoutAccount: { type: mongoose.Schema.Types.ObjectId, ref: "PayoutAccount", default: null },
    landlord: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
    actor: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    actorRole: { type: String, enum: ["tenant", "landlord", "admin", "system", "bachs"], required: true },
    ipAddress: { type: String, default: null },
    userAgent: { type: String, default: null },
    before: { type: mongoose.Schema.Types.Mixed, default: null },
    after: { type: mongoose.Schema.Types.Mixed, default: null },
    amount: { type: Number, default: null }, // kobo
    bachsEventId: { type: String, default: null },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true },
);

for (const op of [
  "updateOne",
  "updateMany",
  "findOneAndUpdate",
  "findOneAndReplace",
  "replaceOne",
  "deleteOne",
  "deleteMany",
  "findOneAndDelete",
]) {
  paymentAuditSchema.pre(op, function () {
    throw new Error(IMMUTABLE);
  });
}
paymentAuditSchema.pre("save", function () {
  if (!this.isNew) throw new Error(IMMUTABLE);
});

paymentAuditSchema.index({ payment: 1, createdAt: 1 });

module.exports = mongoose.model("PaymentAudit", paymentAuditSchema);
