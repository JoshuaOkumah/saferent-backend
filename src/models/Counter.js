const mongoose = require("mongoose");

/**
 * Named sequences for human-readable numbers (agreement references, lease
 * numbers). Incremented atomically with findOneAndUpdate + $inc, so two
 * concurrent requests can never be handed the same number.
 *
 * _id is the sequence name, e.g. "leaseNumber:2026".
 */
const counterSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    seq: { type: Number, required: true, default: 0 },
  },
  { versionKey: false },
);

module.exports = mongoose.model("Counter", counterSchema);
