require("../helpers/mocks");
const { api } = require("../helpers/request");
const app = require("../../../src/app");
const Lease = require("../../../src/models/Lease");
const Payment = require("../../../src/models/Payment");
const PaymentAudit = require("../../../src/models/PaymentAudit");
const PayoutAccount = require("../../../src/models/PayoutAccount");
const provider = require("../../../src/payments/providers/bachs.provider");
const { resetPaymentsConfig } = require("../../../src/payments/config");
const { createFullStack, createProperty, createUnit, createTenant, createTenantUserAccount, createActiveLease } = require("../factories");
const { createFakeBachs, deliver, checkoutCompleted } = require("../helpers/fakeBachs");
const { getTokenForUser } = require("../helpers/auth");

let stack;
let bachs;

// A ₦850,000-a-year lease paid monthly: ₦70,833.33 each month, from 1 Jan 2027.
const monthly = {
  status: "Active",
  rentAmount: 850000,
  paymentFrequency: "Monthly",
  rentDueDay: 1,
  startDate: new Date("2027-01-01"),
  endDate: new Date("2027-12-31"),
};

beforeEach(async () => {
  bachs = createFakeBachs();
  stack = await createFullStack();
  await Lease.updateOne({ _id: stack.lease._id }, { $set: monthly });
});

const checkout = (body = { leaseId: stack.lease._id, period: "2027-01-01" }, token = stack.tenantToken) =>
  api.post("/api/payments/checkout", body, token);

describe("POST /api/payments/checkout", () => {
  test("201 — the server computes every amount and opens a Bachs checkout", async () => {
    const res = await checkout({ leaseId: stack.lease._id, period: "2027-01-01", amount: 1, total: 1, platformFee: 0 });
    expect(res.status).toBe(201);
    expect(res.body.reused).toBe(false);
    expect(res.body.data.amounts).toEqual({ instalment: 7083333, serviceFee: 15000, total: 7098333 });
    expect(res.body.data.checkoutUrl).toMatch(/^https:\/\/checkout\.sandbox\.bachs\.io\//);
    expect(res.body.data.reference).toMatch(/^RS-PAY-\d{4}-\d{6}$/);

    // The tenant sees what they pay, not the split.
    expect(res.body.data.amounts.commission).toBeUndefined();

    const args = provider.createCheckout.mock.calls[0][0];
    expect(args.totalKobo).toBe(7098333);
    expect(args.platformFeeKobo).toBe(369167);
    expect(args.destinationAccountId).toBe(`acct_test_${stack.landlord._id}`);
    expect(args.paymentMethodTypes).toEqual(["NGN_BANK_TRANSFER"]);
    expect(args.idempotencyKey).toBe(`rentsafe-checkout-${res.body.data._id}`);

    const payment = await Payment.findById(res.body.data._id);
    expect(payment.amounts.landlordShare).toBe(6729166);
    expect(payment.status).toBe("pending");
    expect(await PaymentAudit.countDocuments({ payment: payment._id, event: "PAYMENT_CREATED" })).toBe(1);
  });

  test("200 — reuses the open checkout for the same period", async () => {
    const first = await checkout();
    const second = await checkout();
    expect(second.status).toBe(200);
    expect(second.body.reused).toBe(true);
    expect(second.body.data._id).toBe(first.body.data._id);
    expect(provider.createCheckout).toHaveBeenCalledTimes(1);
  });

  test("409 — the period is already paid", async () => {
    const res = await checkout();
    const payment = await Payment.findById(res.body.data._id);
    const charge = bachs.pay(payment.bachsCheckoutId);
    expect((await deliver(app, checkoutCompleted(payment, charge.chargeId))).status).toBe(200);

    const again = await checkout();
    expect(again.status).toBe(409);
    expect(again.body.message).toMatch(/already been paid/);
  });

  test("an expired checkout is replaced by a new one", async () => {
    const first = await checkout();
    const payment = await Payment.findById(first.body.data._id);
    bachs.state.checkouts.get(payment.bachsCheckoutId).status = "expired";
    await Payment.updateOne({ _id: payment._id }, { $set: { checkoutExpiresAt: new Date(Date.now() - 1000) } });

    const second = await checkout();
    expect(second.status).toBe(201);
    expect(second.body.data._id).not.toBe(first.body.data._id);
    expect((await Payment.findById(payment._id)).status).toBe("expired");
  });

  test("404 — someone else's lease", async () => {
    const otherTenant = await createTenant(stack.landlord._id, { email: "other.tenant@test.com" });
    const otherUser = await createTenantUserAccount(otherTenant._id, stack.landlord._id, {
      email: "other.tenant@test.com",
      phone: "08011112222",
    });
    const res = await checkout(undefined, getTokenForUser(otherUser));
    expect(res.status).toBe(404);
    expect(provider.createCheckout).not.toHaveBeenCalled();
  });

  test("403 — landlords don't pay rent", async () => {
    expect((await checkout(undefined, stack.landlordToken)).status).toBe(403);
  });

  test("409 — the landlord's payout account isn't verified", async () => {
    for (const status of ["pending", "awaiting_confirmation", "name_mismatch", "disabled"]) {
      await PayoutAccount.updateOne({ landlord: stack.landlord._id }, { $set: { status } });
      const res = await checkout();
      expect(res.status).toBe(409);
      expect(res.body.message).toMatch(/hasn't finished setting up how they're paid/);
    }
    expect(provider.createCheckout).not.toHaveBeenCalled();
  });

  test("409 — the lease isn't active", async () => {
    await Lease.updateOne({ _id: stack.lease._id }, { $set: { status: "Pending" } });
    expect((await checkout()).status).toBe(409);
    await Lease.updateOne({ _id: stack.lease._id }, { $set: { status: "Terminated" } });
    expect((await checkout()).status).toBe(409);
  });

  test("400 — not a due date, or not a date", async () => {
    expect((await checkout({ leaseId: stack.lease._id, period: "2027-01-15" })).status).toBe(400);
    expect((await checkout({ leaseId: stack.lease._id, period: "2028-01-01" })).status).toBe(400);
    expect((await checkout({ leaseId: stack.lease._id, period: "January" })).status).toBe(400);
  });

  test("502 — Bachs refuses: the payment fails and the period stays payable", async () => {
    provider.createCheckout.mockRejectedValueOnce(new provider.BachsError("down", { status: 503, transient: true }));
    const res = await checkout();
    expect(res.status).toBe(502);
    const failed = await Payment.findOne({ lease: stack.lease._id });
    expect(failed.status).toBe("failed");
    expect(failed.openKey).toBeUndefined();
    expect((await checkout()).status).toBe(201);
  });

  describe("cards", () => {
    afterEach(() => {
      process.env.PAYMENTS_CARDS_ENABLED = "false";
      resetPaymentsConfig();
    });

    test("off by default; on, only up to ₦500,000", async () => {
      process.env.PAYMENTS_CARDS_ENABLED = "true";
      resetPaymentsConfig();
      await checkout();
      expect(provider.createCheckout.mock.calls[0][0].paymentMethodTypes).toEqual(["NGN_BANK_TRANSFER", "NGN_CARD"]);

      // ₦850,000 paid annually is over the card limit: bank transfer only.
      await Lease.updateOne({ _id: stack.lease._id }, { $set: { paymentFrequency: "Annually" } });
      await Payment.deleteMany({});
      await checkout();
      expect(provider.createCheckout.mock.calls[1][0].paymentMethodTypes).toEqual(["NGN_BANK_TRANSFER"]);
    });
  });
});

describe("reading payments", () => {
  let paid;

  beforeEach(async () => {
    const res = await checkout();
    paid = await Payment.findById(res.body.data._id);
    const charge = bachs.pay(paid.bachsCheckoutId);
    await deliver(app, checkoutCompleted(paid, charge.chargeId));
    paid = await Payment.findById(paid._id);
  });

  test("GET /:id — tenant and landlord see their own views", async () => {
    const tenantView = await api.get(`/api/payments/${paid._id}`, stack.tenantToken);
    expect(tenantView.status).toBe(200);
    expect(tenantView.body.data.status).toBe("paid");

    const landlordView = await api.get(`/api/payments/${paid._id}`, stack.landlordToken);
    expect(landlordView.body.data.amounts).toMatchObject({ commission: 354167, landlordShare: 6729166, recovered: 0 });
    expect(landlordView.body.data.amounts.platformFee).toBeUndefined();
    // Named for the ledger: tenant, unit and property.
    expect(landlordView.body.data.tenant).toEqual({
      _id: String(stack.tenant._id),
      firstName: stack.tenant.firstName,
      lastName: stack.tenant.lastName,
    });
    expect(landlordView.body.data.unit).toEqual({ _id: String(stack.unit._id), unitNumber: stack.unit.unitNumber });
    expect(landlordView.body.data.property).toEqual({ _id: String(stack.property._id), name: stack.property.name });
    // The tenant's own view doesn't carry them.
    expect(tenantView.body.data.tenant).toBeUndefined();
  });

  test("GET /:id — someone else's payment is a 404", async () => {
    const User = require("../../../src/models/User");
    const other = await User.create({
      name: "Other Landlord",
      email: "otherl@test.com",
      phone: "08000000001",
      password: "Landlord@Test1",
      role: "landlord",
      isVerified: true,
      accountStatus: "Active",
    });
    expect((await api.get(`/api/payments/${paid._id}`, getTokenForUser(other))).status).toBe(404);
    expect((await api.get(`/api/payments/${paid._id}/receipt`, getTokenForUser(other))).status).toBe(404);
    expect((await api.get("/api/payments/not-an-id", stack.tenantToken)).status).toBe(404);
  });

  test("GET /?status=paid&year= — the shape the landlord Overview reads", async () => {
    const res = await api.get("/api/payments?status=paid&year=2027&page=1&limit=100", stack.landlordToken);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({ amount: 70833.33, year: 2027, status: "paid" });
    expect(res.body.data[0].tenant.firstName).toBe(stack.tenant.firstName);
    expect(res.body.data[0].unit.unitNumber).toBe(stack.unit.unitNumber);
    expect(res.body.data[0].property.name).toBe(stack.property.name);
    expect(res.body.data[0].lease).toBe(String(stack.lease._id));
    expect(res.body.pagination.totalPages).toBe(1);

    expect((await api.get("/api/payments?status=paid&year=2026", stack.landlordToken)).body.data).toHaveLength(0);
    expect((await api.get("/api/payments?status=pending", stack.landlordToken)).body.data).toHaveLength(0);
  });

  test("paid_out still counts as paid", async () => {
    await Payment.updateOne({ _id: paid._id }, { $set: { status: "paid_out" } });
    const res = await api.get("/api/payments?status=paid&year=2027", stack.landlordToken);
    expect(res.body.data).toHaveLength(1);
  });

  test("GET /api/leases/:id/payments — the landlord's lease ledger", async () => {
    const res = await api.get(`/api/leases/${stack.lease._id}/payments`, stack.landlordToken);
    expect(res.status).toBe(200);
    expect(res.body.data[0].reference).toBe(paid.reference);
    expect(res.body.data[0].tenant.lastName).toBe(stack.tenant.lastName);
    expect(res.body.data[0].lease).toBe(String(stack.lease._id));
  });

  test("GET /:id/receipt — a PDF, only once paid", async () => {
    const res = await api
      .get(`/api/payments/${paid._id}/receipt`, stack.tenantToken)
      .buffer(true)
      .parse((r, cb) => {
        const chunks = [];
        r.on("data", (c) => chunks.push(c));
        r.on("end", () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    const text = res.body.toString("latin1");
    expect(text.startsWith("%PDF-")).toBe(true);
    expect(text).toContain(paid.reference);
    expect(text).toContain("70,983.33");

    // A second, unpaid period has no receipt yet.
    const open = await checkout({ leaseId: stack.lease._id, period: "2027-02-01" });
    expect((await api.get(`/api/payments/${open.body.data._id}/receipt`, stack.tenantToken)).status).toBe(409);
  });
});

describe("a second landlord's lease", () => {
  test("rent goes to that lease's landlord's account", async () => {
    const { createLandlord } = require("../helpers/auth");
    const landlord = await createLandlord({ email: "second@test.com", phone: "08022223333" });
    const property = await createProperty(landlord._id);
    const unit = await createUnit(property._id, landlord._id);
    const tenant = await createTenant(landlord._id, { email: "t2@test.com" });
    const user = await createTenantUserAccount(tenant._id, landlord._id, { email: "t2@test.com", phone: "08033334444" });
    const lease = await createActiveLease(tenant._id, property._id, unit._id, landlord._id, monthly);

    const res = await api.post("/api/payments/checkout", { leaseId: lease._id, period: "2027-03-01" }, getTokenForUser(user));
    expect(res.status).toBe(201);
    expect(provider.createCheckout.mock.calls[0][0].destinationAccountId).toBe(`acct_test_${landlord._id}`);
  });
});

describe("rate limit", () => {
  afterEach(() => {
    delete process.env.PAYMENTS_RATE_LIMIT_TEST;
  });

  test("checkout is limited per user: 10 attempts per 15 minutes", async () => {
    process.env.PAYMENTS_RATE_LIMIT_TEST = "1";
    const statuses = [];
    for (let i = 0; i < 11; i++) statuses.push((await checkout()).status);
    expect(statuses.slice(0, 10).every((s) => s === 200 || s === 201)).toBe(true);
    expect(statuses[10]).toBe(429);
  });
});
