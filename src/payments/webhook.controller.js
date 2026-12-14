// POST /api/webhooks/bachs. Mounted with express.raw (before express.json) so
// the signature is checked over the exact bytes Bachs signed.
//
//  1. Verify X-Bachs-Signature-V2 (401 on a missing, bad or stale signature).
//  2. Dedupe on Bachs's event id (a unique index): a handled repeat is 200, no-op.
//  3. Hand off to the services, which re-read everything from Bachs before
//     changing money state. Bachs wants a 2xx within 10 s; a failure answers
//     500 so Bachs retries, and the event can be processed again.

const WebhookEvent = require("../models/WebhookEvent");
const provider = require("./providers/bachs.provider");
const payments = require("./payment.service");
const payouts = require("./payout.service");

const route = async (event, ctx) => {
  const data = event.data || {};
  const occurredAt = event.created_at ? new Date(event.created_at) : new Date();
  switch (event.type) {
    case "checkout.completed":
      return payments.onCheckoutCompleted(data, ctx);
    case "checkout.expired":
      return payments.onCheckoutExpired(data, ctx);
    case "transfer.created":
      return payments.onTransferCreated(data, ctx);
    case "payout.paid":
      return payments.onPayoutPaid(event.account, data, occurredAt, ctx);
    case "payout.failed":
      return payments.onPayoutFailed(event.account, data, occurredAt, ctx);
    case "payout_destination.approved":
      return payouts.checkDestination({ accountId: event.account, destinationId: data.destination_id }, ctx);
    case "account.updated":
      return payouts.syncAccountStatus(event.account || data.account, ctx);
    case "capability.updated":
      return payouts.syncAccountStatus(event.account || data.account, ctx);
    case "refund.created":
    case "refund.paid":
    case "refund.failed":
      return payments.onRefundEvent(event.type, data, ctx);
    case "dispute.created":
    case "dispute.updated":
    case "dispute.won":
    case "dispute.lost":
      return payments.onDisputeEvent(event.type, data, ctx);
    default:
      return "ignored: unhandled type";
  }
};

/** Claim an event for processing. Returns false when it was already handled. */
const claim = async (event) => {
  try {
    await WebhookEvent.create({
      eventId: event.id,
      type: event.type,
      account: event.account || null,
      eventCreatedAt: event.created_at ? new Date(event.created_at) : null,
    });
    return true;
  } catch (err) {
    if (err.code !== 11000) throw err;
    // Seen before. Only a delivery whose processing failed is tried again.
    const retried = await WebhookEvent.findOneAndUpdate(
      { eventId: event.id, status: "failed" },
      { $set: { status: "processing" }, $inc: { attempts: 1 } },
    );
    return Boolean(retried);
  }
};

const handleBachsWebhook = async (req, res) => {
  const verdict = provider.verifyWebhook(req.body, req.headers);
  if (!verdict.ok) {
    console.warn(`[webhook] Rejected a Bachs delivery: ${verdict.reason}`);
    return res.status(401).json({ success: false, message: "Invalid signature" });
  }

  let event;
  try {
    event = JSON.parse(req.body.toString("utf8"));
  } catch {
    return res.status(400).json({ success: false, message: "Invalid JSON" });
  }
  if (!event || typeof event.id !== "string" || !event.id.startsWith("evt_") || typeof event.type !== "string") {
    return res.status(400).json({ success: false, message: "Not a Bachs event" });
  }

  if (!(await claim(event))) {
    return res.status(200).json({ success: true, duplicate: true });
  }

  const ctx = { actorRole: "bachs", bachsEventId: event.id };
  try {
    const result = String(await route(event, ctx));
    const status = result.startsWith("rejected") ? "rejected" : result.startsWith("ignored") ? "ignored" : "processed";
    await WebhookEvent.updateOne({ eventId: event.id }, { $set: { status, result } });
    return res.status(200).json({ success: true, result });
  } catch (err) {
    console.error(`[webhook] ${event.type} ${event.id} failed: ${err.message}`);
    await WebhookEvent.updateOne({ eventId: event.id }, { $set: { status: "failed", result: err.message.slice(0, 500) } });
    return res.status(500).json({ success: false, message: "Processing failed; Bachs will retry" });
  }
};

module.exports = { handleBachsWebhook, route };
