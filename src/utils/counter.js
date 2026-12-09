const Counter = require("../models/Counter");
const escapeRegex = require("./escapeRegex");

const DUPLICATE_KEY = 11000;

/**
 * Return the next value of a named sequence, atomically.
 *
 * The first time a sequence is used it is seeded from existing data
 * (seedFromExisting resolves to the highest number already issued), so
 * numbers created before the counter existed are never reused.
 *
 * Counters are deliberately not part of any transaction: a failed request
 * leaves a gap in the numbering rather than holding a write lock on the
 * counter document for the whole transaction.
 */
const nextSequence = async (name, seedFromExisting = async () => 0) => {
  const existing = await Counter.findOneAndUpdate(
    { _id: name },
    { $inc: { seq: 1 } },
    { returnDocument: "after" },
  );
  if (existing) return existing.seq;

  // First use: seed from data. $max keeps a higher value if a concurrent
  // request seeded (and maybe incremented) first.
  const seed = Number(await seedFromExisting()) || 0;
  try {
    await Counter.updateOne(
      { _id: name },
      { $max: { seq: seed } },
      { upsert: true },
    );
  } catch (err) {
    // Two upserts racing on a new _id: one wins, the other gets a
    // duplicate-key error. The document exists either way.
    if (err.code !== DUPLICATE_KEY) throw err;
  }

  const next = await Counter.findOneAndUpdate(
    { _id: name },
    { $inc: { seq: 1 } },
    { returnDocument: "after", upsert: true },
  );
  return next.seq;
};

/**
 * Highest numeric suffix among values of `field` that start with `prefix`.
 * Compared as numbers, not strings, so 10000 sorts above 9999.
 */
const maxNumericSuffix = async (Model, field, prefix) => {
  const [row] = await Model.aggregate([
    { $match: { [field]: { $regex: `^${escapeRegex(prefix)}\\d+$` } } },
    {
      $group: {
        _id: null,
        max: {
          $max: {
            $toLong: {
              $substrCP: [
                `$${field}`,
                prefix.length,
                { $subtract: [{ $strLenCP: `$${field}` }, prefix.length] },
              ],
            },
          },
        },
      },
    },
  ]);
  return Number(row?.max || 0);
};

module.exports = { nextSequence, maxNumericSuffix };
