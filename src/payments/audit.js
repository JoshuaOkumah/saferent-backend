const crypto = require("crypto");
const PaymentAudit = require("../models/PaymentAudit");

/**
 * Append a PaymentAudit record, in the caller's transaction when given one.
 * Throws on failure: a money change must not commit without its record.
 *
 * `ctx` describes who acted: { actor, actorRole, ipAddress, userAgent,
 * bachsEventId }. Webhooks and jobs use actorRole "bachs" or "system".
 */
const recordPaymentAudit = async (
  { event, payment = null, payoutAccount = null, landlord = null, before = null, after = null, amount = null, metadata = {} },
  ctx = {},
  session = null,
) => {
  const [doc] = await PaymentAudit.create(
    [
      {
        eventId: `PAU-${crypto.randomBytes(12).toString("hex").toUpperCase()}`,
        event,
        payment,
        payoutAccount,
        landlord,
        actor: ctx.actor || null,
        actorRole: ctx.actorRole || "system",
        ipAddress: ctx.ipAddress || null,
        userAgent: ctx.userAgent || null,
        before,
        after,
        amount,
        bachsEventId: ctx.bachsEventId || null,
        metadata,
      },
    ],
    session ? { session } : {},
  );
  return doc;
};

/** The request context of a person acting through the API. */
const requestContext = (req) => ({
  actor: req.user ? req.user.id : null,
  actorRole: req.user ? req.user.role : "system",
  ipAddress: req.ip || null,
  userAgent: req.headers ? req.headers["user-agent"] || null : null,
});

module.exports = { recordPaymentAudit, requestContext };
