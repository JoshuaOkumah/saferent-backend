const bachsService = require("../services/bachsService");
const {
  processProviderEvent,
  findPaymentForEvent,
} = require("../services/paymentService");
const Payment = require("../models/Payment");
const ApiError = require("../utils/ApiError");

/**
 * Bachs webhook handler.
 *
 * Event contract (https://docs.bachs.io/guides/webhooks/overview):
 *   { id, type, created_at, organization_id, data }
 * Delivery is at-least-once — deduplicate on `id`.
 *
 * The signature (and its 300s timestamp tolerance) was already verified by
 * verifyBachsWebhook. This module only routes documented event types and
 * decides the internal status transition; the state machine inside
 * paymentService makes the actual write safe against duplicates and
 * out-of-order deliveries.
 */

// Events that never change the payment status — they only record that we
// heard from the provider (partial payment, session lifecycle noise).
const recordWithoutTransition = async (event, eventId) => {
  const payment = await findPaymentForEvent(event);
  if (!payment) {
    console.warn("[Webhook] No payment for non-transitioning event:", eventId);
    return;
  }
  await Payment.updateOne(
    { _id: payment._id, status: { $in: ["pending", "processing"] } },
    { $set: { providerResponse: event, webhookProcessedAt: new Date() } },
  );
};

const respond = (res, result) => {
  switch (result.outcome) {
    case "applied":
      return res.status(200).json({ received: true });
    case "duplicate":
      return res
        .status(200)
        .json({ received: true, note: "Already processed" });
    case "ignored":
      console.warn(`[Webhook] Ignored event: ${result.reason}`);
      return res
        .status(200)
        .json({ received: true, note: `Ignored: ${result.reason}` });
    case "rejected":
      // Deterministic verification failure — retrying will not fix it.
      return res.status(200).json({
        received: true,
        note: "Verification failed — payment not updated",
      });
    default:
      return res.status(200).json({ received: true });
  }
};

const applyEvent = async (res, { event, targetStatus, eventId }) => {
  try {
    const result = await processProviderEvent({ event, targetStatus, eventId });
    return respond(res, result);
  } catch (err) {
    if (err instanceof ApiError && err.statusCode === 404) {
      // Data problem, not transient — acknowledge so Bachs stops retrying,
      // but log loudly for reconciliation.
      console.error(
        "[Webhook] Payment not found for event:",
        eventId,
        "type:",
        event.type,
      );
      return res
        .status(200)
        .json({ received: true, note: "Payment not found — logged" });
    }

    // Transient failure (DB or provider outage) — 500 so Bachs retries.
    console.error(
      "[Webhook] Processing failed, will allow retry:",
      err.message,
    );
    return res
      .status(500)
      .json({ received: false, error: "Processing failed" });
  }
};

// ─── POST /api/webhooks/bachs ─────────────────────────────────────────────────
const handleBachsWebhook = async (req, res) => {
  const event = req.bachsEvent;
  const eventId = event.id;
  const type = event.type;

  if (!type || typeof type !== "string") {
    console.warn("[Webhook] Event without a type field — ignored");
    return res.status(200).json({ received: true, note: "No event type" });
  }

  switch (type) {
    // Charge reached a successful state — the only path to `paid`,
    // and it is verified against the Bachs API before anything is written.
    case "collection.succeeded": {
      const targetStatus = bachsService.mapChargeStatus(
        event.data && event.data.status,
      );
      if (!targetStatus) {
        console.warn(
          "[Webhook] Unmapped collection.succeeded status:",
          event.data && event.data.status,
        );
        return res
          .status(200)
          .json({ received: true, note: "Status ignored" });
      }
      if (targetStatus === "processing") {
        await recordWithoutTransition(event, eventId);
        return res.status(200).json({ received: true, note: "In flight" });
      }
      return applyEvent(res, { event, targetStatus, eventId });
    }

    // Customer finished the session; money moved only when Bachs says paid.
    case "checkout.completed": {
      if (
        !event.data ||
        event.data.payment_status !== "paid" ||
        !event.data.charge
      ) {
        // Customer finished the session but no money moved (free/setup).
        return res
          .status(200)
          .json({ received: true, note: "No payment collected" });
      }
      return applyEvent(res, {
        event,
        targetStatus: "paid",
        eventId,
      });
    }

    // Charge reached a failed terminal state (FAILED or EXPIRED).
    case "collection.failed": {
      const targetStatus = bachsService.mapChargeStatus(
        event.data && event.data.status,
      );
      if (!targetStatus || targetStatus === "processing") {
        console.warn(
          "[Webhook] Unmapped collection.failed status:",
          event.data && event.data.status,
        );
        return res
          .status(200)
          .json({ received: true, note: "Status ignored" });
      }
      return applyEvent(res, { event, targetStatus, eventId });
    }

    // Session window elapsed with no payment.
    case "checkout.expired":
      return applyEvent(res, { event, targetStatus: "expired", eventId });

    // Refund delivered to the customer.
    case "refund.paid":
      return applyEvent(res, { event, targetStatus: "refunded", eventId });

    // Partial payment — record it, never mark the rent as paid.
    case "collection.underpaid":
      console.warn(
        "[Webhook] Underpaid charge:",
        event.data && event.data.amount_remaining,
        event.data && event.data.currency,
      );
      await recordWithoutTransition(event, eventId);
      return res.status(200).json({ received: true, note: "Underpaid" });

    // Documented events we do not act on.
    case "refund.created":
    case "refund.failed":
    case "dispute.created":
    case "dispute.updated":
      return res.status(200).json({ received: true, note: "Ignored event" });

    default:
      // Unknown/future event type — acknowledge so Bachs does not retry
      // forever, but never act on it.
      console.warn(`[Webhook] Unrecognized event type: ${type}`);
      return res
        .status(200)
        .json({ received: true, note: "Unrecognized event ignored" });
  }
};

module.exports = { handleBachsWebhook };
