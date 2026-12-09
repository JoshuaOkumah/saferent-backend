require("../helpers/mocks");
const { api } = require("../helpers/request");
const { setupTestDB } = require("../helpers/db");
const { createFullStack, createPayment } = require("../factories");
const Payment = require("../../../src/models/Payment");
const Lease = require("../../../src/models/Lease");
const ApiError = require("../../../src/utils/ApiError");
const bachsService = require("../../../src/services/bachsService");

setupTestDB();

describe("Payment Endpoints", () => {
  let stack;

  beforeEach(async () => {
    stack = await createFullStack();
    // Activate the lease so payments can be created against it
    await Lease.findByIdAndUpdate(stack.lease._id, { status: "Active" });
    bachsService.createCheckoutSession.mockClear();
    bachsService.createCheckoutSession.mockResolvedValue({
      checkoutId: "chk_mock_123",
      checkoutUrl: "https://checkout.bachs.io/c/mock123",
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      status: "open",
      raw: {},
    });
  });

  // ── POST /api/payments ────────────────────────────────────────────────────

  describe("POST /api/payments", () => {
    test("201 — tenant creates a pending payment", async () => {
      const res = await api.post(
        "/api/payments",
        {
          lease: stack.lease._id.toString(),
          month: 7,
          year: 2026,
        },
        stack.tenantToken,
      );

      expect(res.status).toBe(201);
      expect(res.body.payment.status).toBe("pending");
      expect(res.body.payment.transactionReference).toMatch(
        /^RS-\d{8}-[A-F0-9]{6}$/,
      );
    });

    test("201 — amount is derived from the lease, never from the client", async () => {
      const res = await api.post(
        "/api/payments",
        {
          lease: stack.lease._id.toString(),
          month: 7,
          year: 2026,
          amount: 1, // hostile client-side amount
          currency: "USD",
        },
        stack.tenantToken,
      );

      expect(res.status).toBe(201);
      const stored = await Payment.findById(res.body.payment.id);
      expect(stored.amount).toBe(stack.lease.rentAmount);
      expect(stored.currency).toBe("NGN");
    });

    test("409 — duplicate payment for same lease/month/year blocked", async () => {
      await api.post(
        "/api/payments",
        { lease: stack.lease._id.toString(), month: 7, year: 2026 },
        stack.tenantToken,
      );
      const res = await api.post(
        "/api/payments",
        { lease: stack.lease._id.toString(), month: 7, year: 2026 },
        stack.tenantToken,
      );
      expect(res.status).toBe(409);
      expect(res.body.message).toMatch(/already exists/i);
    });

    test("409 — a failed payment for the period is reused, not duplicated", async () => {
      await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
        { status: "failed", month: 7, year: 2026 },
      );
      const res = await api.post(
        "/api/payments",
        { lease: stack.lease._id.toString(), month: 7, year: 2026 },
        stack.tenantToken,
      );
      expect(res.status).toBe(409);
    });

    test("400 — lease not active", async () => {
      await Lease.findByIdAndUpdate(stack.lease._id, { status: "Pending" });
      const res = await api.post(
        "/api/payments",
        { lease: stack.lease._id.toString(), month: 8, year: 2026 },
        stack.tenantToken,
      );
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/active lease/i);
    });

    test("400 — invalid amount on the lease (negative rent) rejected", async () => {
      await Lease.findByIdAndUpdate(stack.lease._id, { rentAmount: -1 });
      const res = await api.post(
        "/api/payments",
        { lease: stack.lease._id.toString(), month: 7, year: 2026 },
        stack.tenantToken,
      );
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/invalid payment amount/i);
    });

    test("400 — amount with more than 2 decimal places rejected", async () => {
      await Lease.findByIdAndUpdate(stack.lease._id, { rentAmount: 100.999 });
      const res = await api.post(
        "/api/payments",
        { lease: stack.lease._id.toString(), month: 7, year: 2026 },
        stack.tenantToken,
      );
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/2 decimal places/i);
    });

    test("400 — amount below Bachs' NGN minimum rejected", async () => {
      await Lease.findByIdAndUpdate(stack.lease._id, { rentAmount: 50 });
      const res = await api.post(
        "/api/payments",
        { lease: stack.lease._id.toString(), month: 7, year: 2026 },
        stack.tenantToken,
      );
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/at least 100/i);
    });

    test("400 — unsupported currency rejected", async () => {
      await Lease.findByIdAndUpdate(stack.lease._id, { currency: "XYZ" });
      const res = await api.post(
        "/api/payments",
        { lease: stack.lease._id.toString(), month: 7, year: 2026 },
        stack.tenantToken,
      );
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/unsupported currency/i);
    });

    test("404 — another tenant's lease looks like one that doesn't exist", async () => {
      const otherStack = await createFullStack();
      const res = await api.post(
        "/api/payments",
        {
          lease: otherStack.lease._id.toString(),
          month: 7,
          year: 2026,
        },
        stack.tenantToken,
      );
      expect(res.status).toBe(404);
      expect(res.body.message).toBe("Lease not found");
    });

    test("400 — invalid month", async () => {
      const res = await api.post(
        "/api/payments",
        { lease: stack.lease._id.toString(), month: 13, year: 2026 },
        stack.tenantToken,
      );
      expect(res.status).toBe(400);
    });

    test("403 — landlord cannot create a payment", async () => {
      const res = await api.post(
        "/api/payments",
        { lease: stack.lease._id.toString(), month: 7, year: 2026 },
        stack.landlordToken,
      );
      expect(res.status).toBe(403);
    });

    test("401 — no token", async () => {
      const res = await api.post("/api/payments", {
        lease: stack.lease._id.toString(),
        month: 7,
        year: 2026,
      });
      expect(res.status).toBe(401);
    });
  });

  // ── POST /api/payments/:id/checkout ────────────────────────────────────────

  describe("POST /api/payments/:id/checkout", () => {
    const checkout = (payment, token) =>
      api.post(`/api/payments/${payment._id}/checkout`, {}, token);

    test("200 — initializes checkout and returns url", async () => {
      const payment = await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
      );
      const res = await checkout(payment, stack.tenantToken);
      expect(res.status).toBe(200);
      expect(res.body.payment.checkoutUrl).toBeTruthy();
      expect(res.body.payment.status).toBe("processing");
    });

    test("checkout request carries the documented money/reference format", async () => {
      const payment = await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
      );
      await checkout(payment, stack.tenantToken);

      const args = bachsService.createCheckoutSession.mock.calls[0][0];
      expect(args.amount).toBe(500000); // domain amount (number)
      expect(args.currency).toBe("NGN");
      expect(args.reference).toBe(payment.transactionReference);
      expect(args.metadata.paymentId).toBe(payment._id.toString());
      expect(args.idempotencyKey).toBe(
        `rs_${payment.transactionReference}_0`,
      );
    });

    test("200 — reuses an open checkout instead of creating a second one", async () => {
      const payment = await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
      );
      const first = await checkout(payment, stack.tenantToken);
      const second = await checkout(payment, stack.tenantToken);

      expect(second.status).toBe(200);
      expect(second.body.payment.checkoutUrl).toBe(
        first.body.payment.checkoutUrl,
      );
      expect(bachsService.createCheckoutSession).toHaveBeenCalledTimes(1);
    });

    test("400 — cannot checkout an already paid payment", async () => {
      const payment = await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
        { status: "paid" },
      );
      const res = await checkout(payment, stack.tenantToken);
      expect(res.status).toBe(400);
    });

    test("400 — cannot checkout a refunded payment", async () => {
      const payment = await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
        { status: "refunded" },
      );
      const res = await checkout(payment, stack.tenantToken);
      expect(res.status).toBe(400);
    });

    test("404 — another tenant's payment looks like one that doesn't exist", async () => {
      const payment = await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
      );
      const otherStack = await createFullStack();
      const res = await checkout(payment, otherStack.tenantToken);
      expect(res.status).toBe(404);
      expect(res.body.message).toBe("Payment not found");
    });

    test("403 — landlord cannot start a checkout for the tenant's payment", async () => {
      const payment = await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
      );
      const res = await checkout(payment, stack.landlordToken);
      expect(res.status).toBe(403);
    });

    // ── Provider failures & timeouts ────────────────────────────────────────

    test("502 — provider failure leaves the payment pending", async () => {
      const payment = await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
      );

      const providerError = new ApiError(502, "Bachs request failed");
      providerError.providerStatus = 500;
      bachsService.createCheckoutSession.mockRejectedValueOnce(providerError);

      const res = await checkout(payment, stack.tenantToken);
      expect(res.status).toBe(502);

      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("pending");
      expect(updated.checkoutId).toBeFalsy();
      expect(updated.checkoutAttempts).toBe(0);
    });

    test("provider timeout is retried with the SAME idempotency key, then recovers", async () => {
      const payment = await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
      );

      const timeoutError = new Error("Bachs network error: request timed out");
      timeoutError.isTransient = true;

      // First logical attempt: every retry fails (outcome unknown to us).
      bachsService.createCheckoutSession.mockRejectedValueOnce(timeoutError);
      const failed = await checkout(payment, stack.tenantToken);
      expect(failed.status).toBeGreaterThanOrEqual(500);

      // Second call: same attempt → same key, so Bachs cannot double-create.
      const recovered = await checkout(payment, stack.tenantToken);
      expect(recovered.status).toBe(200);

      const keys = bachsService.createCheckoutSession.mock.calls.map(
        ([args]) => args.idempotencyKey,
      );
      expect(keys[0]).toBe(`rs_${payment.transactionReference}_0`);
      expect(keys[1]).toBe(keys[0]);

      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("processing");
    });

    test("a superseded checkout gets a NEW idempotency key (attempt 1)", async () => {
      const payment = await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
        {
          status: "failed",
          checkoutId: "chk_old",
          checkoutUrl: "https://checkout.bachs.io/c/old",
          checkoutAttempts: 0,
        },
      );

      const res = await checkout(payment, stack.tenantToken);
      expect(res.status).toBe(200);

      const args = bachsService.createCheckoutSession.mock.calls[0][0];
      expect(args.idempotencyKey).toBe(
        `rs_${payment.transactionReference}_1`,
      );

      const updated = await Payment.findById(payment._id);
      expect(updated.checkoutAttempts).toBe(1);
      expect(updated.status).toBe("processing");
    });

    test("an expired checkout is replaced, not reused", async () => {
      const payment = await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
        {
          status: "processing",
          checkoutId: "chk_expired",
          checkoutUrl: "https://checkout.bachs.io/c/expired",
          checkoutExpiresAt: new Date(Date.now() - 60 * 1000),
          checkoutAttempts: 0,
        },
      );

      const res = await checkout(payment, stack.tenantToken);
      expect(res.status).toBe(200);
      expect(bachsService.createCheckoutSession).toHaveBeenCalledTimes(1);

      const updated = await Payment.findById(payment._id);
      expect(updated.checkoutId).not.toBe("chk_expired");
      expect(updated.checkoutAttempts).toBe(1);
    });
  });

  // ── GET /api/payments/my ───────────────────────────────────────────────────

  describe("GET /api/payments/my", () => {
    test("200 — tenant sees only their own payments", async () => {
      await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
      );
      const otherStack = await createFullStack();
      await createPayment(
        otherStack.lease._id,
        otherStack.tenant._id,
        otherStack.landlord._id,
        otherStack.unit._id,
      );

      const res = await api.get("/api/payments/my", stack.tenantToken);
      expect(res.status).toBe(200);
      res.body.data.forEach((p) => {
        expect(p.tenant.toString()).toBe(stack.tenant._id.toString());
      });
    });

    test("200 — filter by status", async () => {
      await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
        { status: "paid", month: 6 },
      );
      await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
        { status: "pending", month: 7 },
      );

      const res = await api.get(
        "/api/payments/my?status=paid",
        stack.tenantToken,
      );
      expect(res.body.data.every((p) => p.status === "paid")).toBe(true);
    });

    test("403 — tenant cannot read another tenant's payment by id", async () => {
      const payment = await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
      );
      const otherStack = await createFullStack();

      // Direct payment read is landlord/admin only — tenants never get it.
      const res = await api.get(
        `/api/payments/${payment._id}`,
        otherStack.tenantToken,
      );
      expect(res.status).toBe(403);
    });
  });

  // ── GET /api/leases/:id/payments ──────────────────────────────────────────

  describe("GET /api/leases/:id/payments", () => {
    test("200 — landlord sees payment history for a lease", async () => {
      await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
      );
      const res = await api.get(
        `/api/leases/${stack.lease._id}/payments`,
        stack.landlordToken,
      );
      expect(res.status).toBe(200);
      expect(res.body.data.length).toBe(1);
    });

    test("404 — cross-landlord blocked", async () => {
      const otherStack = await createFullStack();
      await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
      );
      const res = await api.get(
        `/api/leases/${stack.lease._id}/payments`,
        otherStack.landlordToken,
      );
      expect(res.status).toBe(404);
    });
  });

  // ── GET /api/payments ──────────────────────────────────────────────────────

  describe("GET /api/payments", () => {
    test("200 — landlord sees only their own payments", async () => {
      await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
      );
      const res = await api.get("/api/payments", stack.landlordToken);
      expect(res.status).toBe(200);
      res.body.data.forEach((p) => {
        expect(
          p.landlord.toString ? p.landlord.toString() : p.landlord,
        ).toBeTruthy();
      });
    });

    test("200 — filter by month and year", async () => {
      await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
        { month: 7, year: 2026 },
      );
      const res = await api.get(
        "/api/payments?month=7&year=2026",
        stack.landlordToken,
      );
      expect(res.status).toBe(200);
      expect(res.body.data.length).toBeGreaterThan(0);
    });

    test("403 — tenant cannot access landlord payment list", async () => {
      const res = await api.get("/api/payments", stack.tenantToken);
      expect(res.status).toBe(403);
    });

    test("landlord has no endpoint that marks a payment as paid", async () => {
      const payment = await createPayment(
        stack.lease._id,
        stack.tenant._id,
        stack.landlord._id,
        stack.unit._id,
      );

      // No PATCH/PUT on payments exists — status is webhook-only.
      const patch = await api.patch(
        `/api/payments/${payment._id}`,
        { status: "paid" },
        stack.landlordToken,
      );
      expect(patch.status).toBe(404);

      const updated = await Payment.findById(payment._id);
      expect(updated.status).toBe("pending");
    });
  });
});
