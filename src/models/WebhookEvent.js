const mongoose = require("mongoose");

// Every Bachs webhook delivery RentSafe has accepted, by Bachs's event id.
// The unique index is the dedupe: a repeat of an event that was handled is
// answered 200 and does nothing.

const webhookEventSchema = new mongoose.Schema(
  {
    eventId: { type: String, required: true, unique: true }, // evt_...
    type: { type: String, required: true },
    account: { type: String, default: null }, // the connected account, for Connect events
    eventCreatedAt: { type: Date, default: null },
    receivedAt: { type: Date, default: Date.now },
    status: { type: String, enum: ["processing", "processed", "ignored", "rejected", "failed"], default: "processing" },
    result: { type: String, default: null },
    attempts: { type: Number, default: 1 },
  },
  { timestamps: true },
);

webhookEventSchema.index({ status: 1, receivedAt: 1 });

module.exports = mongoose.model("WebhookEvent", webhookEventSchema);
