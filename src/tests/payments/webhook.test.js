/**
 * Webhook tests against the REAL signature verification and the REAL state
 * machine. Only the outbound charge lookup (GET /v1/payments/charges/…) is
 * stubbed, and its result is varied per test to exercise verification.
 */
const crypto = require("crypto");
const request = require("supertest");

jest.mock("../../../src/services/bachsService", () => {
  const actual = jest.requireActual("../../../src/services/bachsService");
  return {
    ...actual,
    getCharge: jest.fn(),
  };
});

const bachsService = require("../../../src/services/bachsService");
const app = require("../../../src/app");
const { setupTestDB } = require("../helpers/db");
const { createFullStack, createPayment } = require("../factories");
const Payment = require("../../../src/models/Payment");
const Lease = require("../../../src/models/Lease");
const ActivityLog = require("../../../src/models/ActivityLog");

setupTestDB();

const SECRET = process.env.BACHS_WEBHOOK_SECRET || "test_webhook_secret";
const FIVE_MINUTES = 300;

const sendSigned = (event, { timestamp, v2 = false, signature } = {}) => {
  // Send the raw JSON as a STRING: supertest JSON-serialises Buffer payloads
  // ({"type":"Buffer",...}), which would change the bytes we just signed.
  const rawBody = JSON.stringify(event);
  const ts = timestamp !== undefined ? timestamp : Math.floor(Date.now() / 1000);
  const sig =
    signature ||
    crypto.createHmac("sha256", SECRET).update(`${ts}.`).update(rawBody).digest("hex");

  const req = request(app)
    .post("/api/webhooks/bachs")
    .set("Content-Type", "application/json");

  if (v2) {
    req.set("x-bachs-signature-v2", `t=${ts},v1=${sig}`);
  } else {
    req.set("x-bachs-timestamp", String(ts));
    req.set("x-bachs-signature", sig);
  }

  return req.send(rawBody);
};

describe("POST /api/webhooks/bachs", () => {
  let stack, payment, eventId;

  const baseEvent = (type, dataOverrides = {}, idOverrides = {}) => ({
    id: idOverrides.id || `evt_${crypto.randomBytes(8).toString("hex")}`,
    type,
    created_at: new Date().toISOString(),
    organization_id: "acct_test",
    data: {
      charge_id: "ch_test_123",
      checkout_id: payment.checkoutId,
      reference: payment.transactionReference,
      status: "SUCCEEDED",
      amount: "500000.00",
      currency: "NGN",
      metadata: { paymentId: payment._id.toString() },
      ...dataOverrides,
    },
  });

  beforeEach(async () => {
    process.env.BACHS_WEBHOOK_SECRET = SECRET;
    stack = await createFullStack();
    await Lease.findByIdAndUpdate(stack.lease._id, { status: "Active" });
    payment = await createPayment(
      stack.lease._id,
      stack.tenant._id,
      stack.landlord._id,
      stack.unit._id,
      {
        status: "processing",
        checkoutId: "chk_test_1",
        checkoutUrl: "https://checkout.bachs.io/c/test1",
        checkoutExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    );
    eventId = `evt_${crypto.randomBytes(8).toString("hex")}`;

    // Default: provider confirms the charge exactly as we expected it.
    bachsService.getCharge.mockReset();
    bachsService.getCharge.mockResolvedValue({
      charge_id: "ch_test_123",
      amount: "500000.00",
      currency: "NGN",
      status: "succeeded",
      metadata: { paymentId: payment._id.toString() },
    });
  });

  // ── Signature verification & replay protection ──────────────────────────

  describe("signature verification", () => {
    test("200 — valid V1 signature (HMAC-SHA256 over {ts}.{raw_body})", async () => {
      const res = await sendSigned(
        baseEvent("collection.succeeded", {}, { id: eventId }),
      );
      expect(res.status).toBe(200);
      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("paid");
    });

    test("200 — valid V2 signature (t=…,v1=…)", async () => {
      const res = await sendSigned(
        baseEvent("collection.succeeded", {}, { id: eventId }),
        { v2: true },
      );
      expect(res.status).toBe(200);
      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("paid");
    });

    test("401 — invalid signature rejected", async () => {
      const res = await sendSigned(baseEvent("collection.succeeded"), {
        signature: "0".repeat(64),
      });
      expect(res.status).toBe(401);
      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("processing");
      expect(bachsService.getCharge).not.toHaveBeenCalled();
    });

    test("401 — missing signature headers rejected", async () => {
      const rawBody = JSON.stringify(baseEvent("collection.succeeded"));
      const res = await request(app)
        .post("/api/webhooks/bachs")
        .set("Content-Type", "application/json")
        .send(rawBody);
      expect(res.status).toBe(401);
    });

    test("401 — replay outside the 300s window rejected", async () => {
      const stale = Math.floor(Date.now() / 1000) - (FIVE_MINUTES + 60);
      const res = await sendSigned(baseEvent("collection.succeeded"), {
        timestamp: stale,
      });
      expect(res.status).toBe(401);
      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("processing");
    });

    test("401 — tampered payload invalidates the signature", async () => {
      const event = baseEvent("collection.succeeded");
      const rawBody = JSON.stringify(event);
      const ts = Math.floor(Date.now() / 1000);
      const sig = crypto
        .createHmac("sha256", SECRET)
        .update(`${ts}.`)
        .update(rawBody)
        .digest("hex");

      const tampered = JSON.parse(JSON.stringify(event));
      tampered.data.amount = "1.00";

      const res = await request(app)
        .post("/api/webhooks/bachs")
        .set("Content-Type", "application/json")
        .set("x-bachs-timestamp", String(ts))
        .set("x-bachs-signature", sig)
        .send(JSON.stringify(tampered));

      expect(res.status).toBe(401);
    });

    test("400 — correctly signed but unparseable payload", async () => {
      const rawBody = "{not json";
      const ts = Math.floor(Date.now() / 1000);
      const sig = crypto
        .createHmac("sha256", SECRET)
        .update(`${ts}.`)
        .update(rawBody)
        .digest("hex");

      const res = await request(app)
        .post("/api/webhooks/bachs")
        .set("Content-Type", "application/json")
        .set("x-bachs-timestamp", String(ts))
        .set("x-bachs-signature", sig)
        .send(rawBody);

      expect(res.status).toBe(400);
    });
  });

  // ── Successful payment ───────────────────────────────────────────────────

  describe("collection.succeeded", () => {
    test("200 — verified success marks payment as paid", async () => {
      const res = await sendSigned(
        baseEvent("collection.succeeded", {}, { id: eventId }),
      );
      expect(res.status).toBe(200);

      const updated = await Payment.findById(payment._id).select(
        "+processedWebhookEventIds",
      );
      expect(updated.status).toBe("paid");
      expect(updated.paidAt).toBeTruthy();
      expect(updated.bachsTransactionId).toBe("ch_test_123");
      expect(updated.processedWebhookEventIds).toContain(eventId);
    });

    test("charge was verified against the Bachs API", async () => {
      await sendSigned(baseEvent("collection.succeeded", {}, { id: eventId }));
      expect(bachsService.getCharge).toHaveBeenCalledWith("ch_test_123");
    });

    test("lease financial totals updated exactly once", async () => {
      await sendSigned(baseEvent("collection.succeeded", {}, { id: eventId }));
      const lease = await Lease.findById(stack.lease._id);
      expect(lease.totalPaid).toBe(payment.amount);
      expect(lease.lastPaymentDate).toBeTruthy();
    });

    test("PAYMENT_MADE activity log written", async () => {
      await sendSigned(baseEvent("collection.succeeded", {}, { id: eventId }));
      const logs = await ActivityLog.find({
        action: "PAYMENT_MADE",
        entityId: payment._id,
      });
      expect(logs.length).toBe(1);
    });

    test("null charge_id falls back to the signed payload (documented case)", async () => {
      const res = await sendSigned(
        baseEvent(
          "collection.succeeded",
          { charge_id: null },
          { id: eventId },
        ),
      );
      expect(res.status).toBe(200);
      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("paid");
      expect(bachsService.getCharge).not.toHaveBeenCalled();
    });
  });

  // ── Verification failures — never mark paid on provider mismatch ────────

  describe("provider verification", () => {
    test("charge amount mismatch → payment stays processing", async () => {
      bachsService.getCharge.mockResolvedValue({
        charge_id: "ch_test_123",
        amount: "1.00",
        currency: "NGN",
        status: "succeeded",
        metadata: { paymentId: payment._id.toString() },
      });

      const res = await sendSigned(
        baseEvent("collection.succeeded", {}, { id: eventId }),
      );
      expect(res.status).toBe(200);
      expect(res.body.note).toMatch(/verification failed/i);

      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("processing");
    });

    test("charge currency mismatch → payment stays processing", async () => {
      bachsService.getCharge.mockResolvedValue({
        charge_id: "ch_test_123",
        amount: "500000.00",
        currency: "USD",
        status: "succeeded",
        metadata: { paymentId: payment._id.toString() },
      });

      await sendSigned(baseEvent("collection.succeeded", {}, { id: eventId }));
      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("processing");
    });

    test("provider says the charge did NOT succeed → payment stays processing", async () => {
      bachsService.getCharge.mockResolvedValue({
        charge_id: "ch_test_123",
        amount: "500000.00",
        currency: "NGN",
        status: "failed",
        metadata: { paymentId: payment._id.toString() },
      });

      await sendSigned(baseEvent("collection.succeeded", {}, { id: eventId }));
      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("processing");
    });

    test("charge does not exist (404) → payment stays processing", async () => {
      const ApiError = require("../../../src/utils/ApiError");
      const err = new ApiError(502, "Bachs request failed");
      err.providerStatus = 404;
      bachsService.getCharge.mockRejectedValue(err);

      await sendSigned(baseEvent("collection.succeeded", {}, { id: eventId }));
      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("processing");
    });

    test("event amount mismatch rejected before any provider call", async () => {
      await sendSigned(
        baseEvent(
          "collection.succeeded",
          { amount: "999999.00" },
          { id: eventId },
        ),
      );
      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("processing");
      expect(bachsService.getCharge).not.toHaveBeenCalled();
    });

    test("charge metadata pointing at another payment rejected", async () => {
      bachsService.getCharge.mockResolvedValue({
        charge_id: "ch_test_123",
        amount: "500000.00",
        currency: "NGN",
        status: "succeeded",
        metadata: { paymentId: "64b00000000000000000dead" },
      });

      await sendSigned(baseEvent("collection.succeeded", {}, { id: eventId }));
      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("processing");
    });

    test("verification outage → 500 so Bachs retries the delivery", async () => {
      const err = new Error("Bachs network error: timeout");
      err.isTransient = true;
      bachsService.getCharge.mockRejectedValue(err);

      const res = await sendSigned(
        baseEvent("collection.succeeded", {}, { id: eventId }),
      );
      expect(res.status).toBe(500);
      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("processing");
    });
  });

  // ── Failure / expiry / refund ────────────────────────────────────────────

  describe("terminal outcomes", () => {
    test("collection.failed (FAILED) → failed", async () => {
      const res = await sendSigned(
        baseEvent(
          "collection.failed",
          { status: "FAILED", reason: "Card declined" },
          { id: eventId },
        ),
      );
      expect(res.status).toBe(200);
      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("failed");
      expect(updated.paidAt).toBeFalsy();
      expect(bachsService.getCharge).not.toHaveBeenCalled();
    });

    test("collection.failed (EXPIRED) → expired", async () => {
      await sendSigned(
        baseEvent("collection.failed", { status: "EXPIRED" }, { id: eventId }),
      );
      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("expired");
    });

    test("checkout.expired → expired", async () => {
      await sendSigned(
        baseEvent(
          "checkout.expired",
          { status: "expired", charge_id: null },
          { id: eventId },
        ),
      );
      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("expired");
    });

    test("refund.paid → refunded (looked up by charge id)", async () => {
      // Reach `paid` first.
      await sendSigned(baseEvent("collection.succeeded", {}, { id: eventId }));

      const refundEvent = {
        id: `evt_${crypto.randomBytes(8).toString("hex")}`,
        type: "refund.paid",
        created_at: new Date().toISOString(),
        organization_id: "acct_test",
        data: {
          refund_id: "ref_123",
          charge_id: "ch_test_123",
          reference: "refund_other_reference",
          status: "paid",
          requested_amount: "500000.00",
          refunded_amount: "500000.00",
        },
      };
      const res = await sendSigned(refundEvent);

      expect(res.status).toBe(200);
      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("refunded");

      const logs = await ActivityLog.find({
        action: "PAYMENT_REFUNDED",
        entityId: payment._id,
      });
      expect(logs.length).toBe(1);
    });

    test("collection.underpaid → stays processing, event recorded", async () => {
      const res = await sendSigned(
        baseEvent(
          "collection.underpaid",
          {
            status: "UNDERPAID",
            amount_paid: "400000.00",
            amount_expected: "500000.00",
            amount_remaining: "100000.00",
          },
          { id: eventId },
        ),
      );
      expect(res.status).toBe(200);

      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("processing");
      expect(updated.providerResponse.type).toBe("collection.underpaid");
      expect(bachsService.getCharge).not.toHaveBeenCalled();
    });
  });

  // ── Idempotency & out-of-order protection ────────────────────────────────

  describe("idempotency and state-machine safety", () => {
    test("same event delivered twice → applied exactly once", async () => {
      const event = baseEvent("collection.succeeded", {}, { id: eventId });
      await sendSigned(event);
      const second = await sendSigned(event);

      expect(second.status).toBe(200);
      expect(second.body.note).toMatch(/already processed/i);

      const lease = await Lease.findById(stack.lease._id);
      expect(lease.totalPaid).toBe(payment.amount); // not doubled

      const logs = await ActivityLog.find({
        action: "PAYMENT_MADE",
        entityId: payment._id,
      });
      expect(logs.length).toBe(1);
    });

    test("a fresh duplicate event id after paid is a no-op", async () => {
      await sendSigned(baseEvent("collection.succeeded", {}, { id: eventId }));
      await sendSigned(
        baseEvent(
          "collection.succeeded",
          {},
          { id: `evt_${crypto.randomBytes(8).toString("hex")}` },
        ),
      );

      const lease = await Lease.findById(stack.lease._id);
      expect(lease.totalPaid).toBe(payment.amount);
      const logs = await ActivityLog.find({
        action: "PAYMENT_MADE",
        entityId: payment._id,
      });
      expect(logs.length).toBe(1);
    });

    test("stale FAILED event cannot regress a paid payment", async () => {
      await sendSigned(baseEvent("collection.succeeded", {}, { id: eventId }));

      const res = await sendSigned(
        baseEvent(
          "collection.failed",
          { status: "FAILED" },
          { id: `evt_${crypto.randomBytes(8).toString("hex")}` },
        ),
      );

      expect(res.status).toBe(200);
      expect(res.body.note).toMatch(/ignored/i);

      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("paid");

      const lease = await Lease.findById(stack.lease._id);
      expect(lease.totalPaid).toBe(payment.amount);
    });

    test("stale FAILED event from a superseded checkout is blocked", async () => {
      // First attempt fails.
      await sendSigned(
        baseEvent("collection.failed", { status: "FAILED" }, { id: eventId }),
      );

      // Tenant retries: a NEW checkout session is created for the payment.
      await Payment.findByIdAndUpdate(payment._id, {
        status: "processing",
        checkoutId: "chk_test_2",
        checkoutAttempts: 1,
      });

      // A late duplicate of the first failure arrives with a new event id.
      const res = await sendSigned(
        baseEvent(
          "collection.failed",
          { status: "FAILED", checkout_id: "chk_test_1" },
          { id: `evt_${crypto.randomBytes(8).toString("hex")}` },
        ),
      );
      expect(res.status).toBe(200);

      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("processing"); // retry not sabotaged

      // The new checkout's success still lands normally.
      await sendSigned(
        baseEvent(
          "collection.succeeded",
          { checkout_id: "chk_test_2" },
          { id: `evt_${crypto.randomBytes(8).toString("hex")}` },
        ),
      );
      const final = await Payment.findById(payment._id);
      expect(final.status).toBe("paid");
    });

    test("duplicate FAILED events with different ids only apply once", async () => {
      await sendSigned(
        baseEvent("collection.failed", { status: "FAILED" }, { id: eventId }),
      );
      await sendSigned(
        baseEvent(
          "collection.failed",
          { status: "FAILED" },
          { id: `evt_${crypto.randomBytes(8).toString("hex")}` },
        ),
      );

      const logs = await ActivityLog.find({
        action: "PAYMENT_FAILED",
        entityId: payment._id,
      });
      expect(logs.length).toBe(1);
    });

    test("refund event arriving before payment is paid is ignored", async () => {
      const refundEvent = {
        id: `evt_${crypto.randomBytes(8).toString("hex")}`,
        type: "refund.paid",
        created_at: new Date().toISOString(),
        data: {
          charge_id: "ch_test_123",
          reference: "refund_x",
          status: "paid",
        },
      };
      await sendSigned(refundEvent);
      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("processing");
    });
  });

  // ── Routing / unknown input ──────────────────────────────────────────────

  describe("event routing", () => {
    test("200 — unknown event type acknowledged and ignored", async () => {
      const res = await sendSigned({
        id: `evt_${crypto.randomBytes(8).toString("hex")}`,
        type: "invoice.paid",
        created_at: new Date().toISOString(),
        data: {},
      });
      expect(res.status).toBe(200);
      expect(res.body.note).toMatch(/unrecognized/i);

      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("processing");
    });

    test("200 — unrecognized charge status acknowledged without changes", async () => {
      const res = await sendSigned(
        baseEvent("collection.succeeded", { status: "SOME_UNKNOWN_STATUS" }),
      );
      expect(res.status).toBe(200);
      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("processing");
    });

    test("200 — checkout.completed without payment does not mark paid", async () => {
      const res = await sendSigned({
        id: `evt_${crypto.randomBytes(8).toString("hex")}`,
        type: "checkout.completed",
        created_at: new Date().toISOString(),
        data: {
          checkout_id: payment.checkoutId,
          status: "completed",
          payment_status: "no_payment_required",
          reference: payment.transactionReference,
          amount: "500000.00",
          currency: "NGN",
        },
      });
      expect(res.status).toBe(200);
      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("processing");
    });

    test("200 — checkout.completed with a paid charge marks paid", async () => {
      const res = await sendSigned({
        id: `evt_${crypto.randomBytes(8).toString("hex")}`,
        type: "checkout.completed",
        created_at: new Date().toISOString(),
        data: {
          checkout_id: payment.checkoutId,
          status: "completed",
          payment_status: "paid",
          reference: payment.transactionReference,
          amount: "500000.00",
          currency: "NGN",
          metadata: { paymentId: payment._id.toString() },
          charge: {
            id: "ch_test_123",
            status: "succeeded",
            amount: "500000.00",
            currency: "NGN",
            metadata: { paymentId: payment._id.toString() },
          },
        },
      });
      expect(res.status).toBe(200);
      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("paid");
      expect(updated.bachsTransactionId).toBe("ch_test_123");
    });

    test("200 — event for an unknown payment acknowledged without changes", async () => {
      const res = await sendSigned({
        id: `evt_${crypto.randomBytes(8).toString("hex")}`,
        type: "collection.succeeded",
        created_at: new Date().toISOString(),
        data: {
          charge_id: "ch_unknown",
          checkout_id: "chk_unknown",
          reference: "RS-99999999-FFFFFF",
          status: "SUCCEEDED",
          amount: "500000.00",
          currency: "NGN",
          metadata: {},
        },
      });
      expect(res.status).toBe(200);
      expect(res.body.note).toMatch(/not found/i);
    });
  });
});
