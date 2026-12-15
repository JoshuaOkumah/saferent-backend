require("../helpers/mocks");
const { api } = require("../helpers/request");
const app = require("../../../src/app");
const transporter = require("../../../src/config/email");
const Lease = require("../../../src/models/Lease");
const Unit = require("../../../src/models/Unit");
const Property = require("../../../src/models/Property");
const User = require("../../../src/models/User");
const Payment = require("../../../src/models/Payment");
const LandlordDebt = require("../../../src/models/LandlordDebt");
const provider = require("../../../src/payments/providers/bachs.provider");
const { runHourly, runDaily } = require("../../../src/payments/reconcile.job");
const { createFullStack } = require("../factories");
const { getTokenForUser } = require("../helpers/auth");
const { createFakeBachs, deliver, event, checkoutCompleted, transferCreated } = require("../helpers/fakeBachs");

let stack;
let bachs;
let adminToken;

const pay = async (period) => {
  const res = await api.post("/api/payments/checkout", { leaseId: stack.lease._id, period }, stack.tenantToken);
  expect(res.status).toBe(201);
  let payment = await Payment.findById(res.body.data._id);
  const charge = bachs.pay(payment.bachsCheckoutId);
  await deliver(app, checkoutCompleted(payment, charge.chargeId));
  payment = await Payment.findById(payment._id);
  expect(payment.status).toBe("paid");
  return payment;
};
const paidOut = async (payment) => {
  await deliver(app, transferCreated(payment));
  await deliver(app, event("payout.paid", { withdrawal_id: `wd_${payment._id}`, amount: "1.00" }, { account: payment.landlordAccountId }));
  return Payment.findById(payment._id);
};
const refund = (payment, reason = "Tenant paid twice by mistake", token = adminToken) =>
  api.post(`/api/admin/payments/${payment._id}/refund`, { reason }, token);
const refundPaid = (payment) =>
  deliver(app, event("refund.paid", { refund_id: payment.refund.bachsRefundId, charge_id: payment.bachsChargeId }));

beforeEach(async () => {
  bachs = createFakeBachs();
  stack = await createFullStack();
  await Lease.updateOne(
    { _id: stack.lease._id },
    {
      $set: {
        status: "Active",
        rentAmount: 850000,
        paymentFrequency: "Monthly",
        rentDueDay: 1,
        startDate: new Date("2027-01-01"),
        endDate: new Date("2027-12-31"),
      },
    },
  );
  await Unit.updateOne({ _id: stack.unit._id }, { $set: { unitNumber: "Flat 3B" } });
  await Property.updateOne({ _id: stack.property._id }, { $set: { name: "Umuchima Court" } });
  const admin = await User.create({
    name: "Ops Admin",
    email: "admin@rentsafe.test",
    phone: "08000000009",
    password: "Admin@Test1",
    role: "admin",
    isVerified: true,
    accountStatus: "Active",
  });
  adminToken = getTokenForUser(admin);
});

describe("POST /api/admin/payments/:id/refund", () => {
  test("admins only; a reason is required", async () => {
    const payment = await pay("2027-01-01");
    expect((await refund(payment, "x", stack.landlordToken)).status).toBe(403);
    expect((await refund(payment, "x", stack.tenantToken)).status).toBe(403);
    expect((await refund(payment, "")).status).toBe(400);
  });

  test("before payout: the landlord's share is taken back first, nothing is owed", async () => {
    const payment = await pay("2027-01-01");
    const res = await refund(payment);
    expect(res.status).toBe(202);

    expect(bachs.state.recoveries).toHaveLength(1);
    expect(bachs.state.recoveries[0]).toMatchObject({
      accountId: payment.landlordAccountId,
      amountKobo: 6729166,
      idempotencyKey: `rentsafe-recover-${payment._id}`,
    });
    expect(bachs.state.refunds[0]).toMatchObject({ chargeId: payment.bachsChargeId, idempotencyKey: `rentsafe-refund-${payment._id}` });
    // Recovery happens before the refund call.
    expect(provider.recoverShare.mock.invocationCallOrder[0]).toBeLessThan(provider.refund.mock.invocationCallOrder[0]);

    let after = await Payment.findById(payment._id);
    expect(after.status).toBe("paid"); // until Bachs says the refund is paid
    expect(after.refund).toMatchObject({ status: "processing", shareRecovered: true, owedByLandlord: 0 });
    expect((await refund(after)).status).toBe(409); // already being refunded

    await refundPaid(after);
    after = await Payment.findById(payment._id);
    expect(after.status).toBe("refunded");
    expect(await LandlordDebt.countDocuments()).toBe(0);

    // The period can be paid again.
    expect((await api.post("/api/payments/checkout", { leaseId: stack.lease._id, period: "2027-01-01" }, stack.tenantToken)).status).toBe(
      201,
    );
  });

  test("after payout: recorded as owed, then recovered from the next payments (≤ 50% each) with a ledger line", async () => {
    let payment = await paidOut(await pay("2027-01-01"));
    expect(payment.status).toBe("paid_out");

    expect((await refund(payment)).status).toBe(202);
    expect(provider.recoverShare).not.toHaveBeenCalled();
    payment = await Payment.findById(payment._id);
    expect(payment.refund.owedByLandlord).toBe(6729166);
    await refundPaid(payment);

    const debt = await LandlordDebt.findOne({ sourcePayment: payment._id });
    expect(debt).toMatchObject({ reason: "refund", amount: 6729166, remaining: 6729166, status: "open" });
    expect(debt.description).toBe("refund for Flat 3B, Umuchima Court");
    const owed = await api.get("/api/payments/debts", stack.landlordToken);
    expect(owed.status).toBe(200);
    expect(owed.body.data).toMatchObject({ owed: 6729166, openCount: 1 });
    expect(owed.body.data.debts[0]).toMatchObject({
      reason: "refund",
      description: "refund for Flat 3B, Umuchima Court",
      amount: 6729166,
      recovered: 0,
      remaining: 6729166,
      status: "open",
    });
    expect((await api.get("/api/payments/debts", stack.tenantToken)).status).toBe(403);

    // Next month: at most half of the landlord's ₦67,291.66 share is recovered.
    const feb = await api.post("/api/payments/checkout", { leaseId: stack.lease._id, period: "2027-02-01" }, stack.tenantToken);
    expect(feb.body.data.amounts.total).toBe(7098333); // the tenant pays the same
    const febPayment = await Payment.findById(feb.body.data._id);
    expect(febPayment.amounts.recovered).toBe(3364583);
    expect(febPayment.amounts.landlordShare).toBe(6729166 - 3364583);
    expect(febPayment.amounts.platformFee).toBe(369167 + 3364583);
    expect(provider.createCheckout.mock.calls.at(-1)[0].platformFeeKobo).toBe(369167 + 3364583);

    const charge = bachs.pay(febPayment.bachsCheckoutId);
    await deliver(app, checkoutCompleted(febPayment, charge.chargeId));
    expect((await LandlordDebt.findById(debt._id)).remaining).toBe(6729166 - 3364583);
    expect((await api.get("/api/payments/debts", stack.landlordToken)).body.data.debts[0]).toMatchObject({
      recovered: 3364583,
      remaining: 6729166 - 3364583,
    });

    // The landlord's ledger shows it as a line item.
    const ledger = await api.get(`/api/payments/${febPayment._id}`, stack.landlordToken);
    expect(ledger.body.data.recoveries).toEqual([{ description: "refund for Flat 3B, Umuchima Court", amount: 3364583 }]);
    expect(ledger.body.data.amounts.recovered).toBe(3364583);
    // The tenant never sees it.
    const tenantView = await api.get(`/api/payments/${febPayment._id}`, stack.tenantToken);
    expect(tenantView.body.data.recoveries).toBeUndefined();

    // March takes the rest, and the debt is settled.
    const mar = await api.post("/api/payments/checkout", { leaseId: stack.lease._id, period: "2027-03-01" }, stack.tenantToken);
    const marPayment = await Payment.findById(mar.body.data._id);
    expect(marPayment.amounts.recovered).toBe(6729166 - 3364583);
    const marCharge = bachs.pay(marPayment.bachsCheckoutId);
    await deliver(app, checkoutCompleted(marPayment, marCharge.chargeId));
    expect(await LandlordDebt.findById(debt._id)).toMatchObject({ remaining: 0, status: "settled" });
    const settled = (await api.get("/api/payments/debts", stack.landlordToken)).body.data;
    expect(settled).toMatchObject({ owed: 0, openCount: 0 });
    expect(settled.debts[0]).toMatchObject({ status: "settled", recovered: 6729166, remaining: 0 });
  });

  test("a recovery reserved by a checkout that lapses is released", async () => {
    let payment = await paidOut(await pay("2027-01-01"));
    await refund(payment);
    payment = await Payment.findById(payment._id);
    await refundPaid(payment);

    const feb = await api.post("/api/payments/checkout", { leaseId: stack.lease._id, period: "2027-02-01" }, stack.tenantToken);
    const febPayment = await Payment.findById(feb.body.data._id);
    expect((await LandlordDebt.findOne()).reserved).toBe(febPayment.amounts.recovered);

    bachs.state.checkouts.get(febPayment.bachsCheckoutId).status = "expired";
    await deliver(
      app,
      event("checkout.expired", { checkout_id: febPayment.bachsCheckoutId, metadata: { paymentId: String(febPayment._id) } }),
    );
    expect((await LandlordDebt.findOne()).reserved).toBe(0);
  });

  test("share already paid out when recovery is tried: owed instead", async () => {
    const payment = await pay("2027-01-01");
    provider.recoverShare.mockRejectedValueOnce(new provider.BachsError("Insufficient balance", { status: 400 }));
    expect((await refund(payment)).status).toBe(202);
    const after = await Payment.findById(payment._id);
    expect(after.refund).toMatchObject({ status: "processing", shareRecovered: false, owedByLandlord: 6729166 });
  });

  test("Bachs down during recovery: 502, nothing refunded, can retry", async () => {
    const payment = await pay("2027-01-01");
    provider.recoverShare.mockRejectedValueOnce(new provider.BachsError("timeout", { transient: true }));
    expect((await refund(payment)).status).toBe(502);
    expect(provider.refund).not.toHaveBeenCalled();
    expect((await refund(payment)).status).toBe(202);
  });

  test("a pending payment can't be refunded", async () => {
    const res = await api.post("/api/payments/checkout", { leaseId: stack.lease._id, period: "2027-01-01" }, stack.tenantToken);
    expect((await refund({ _id: res.body.data._id })).status).toBe(409);
  });
});

describe("reconciliation", () => {
  test("hourly: catches a missed checkout.completed webhook", async () => {
    const res = await api.post("/api/payments/checkout", { leaseId: stack.lease._id, period: "2027-01-01" }, stack.tenantToken);
    const payment = await Payment.findById(res.body.data._id);
    bachs.pay(payment.bachsCheckoutId); // paid at Bachs; no webhook arrives

    // Not yet 30 minutes old: left alone.
    expect((await runHourly()).rechecked).toBe(0);

    const result = await runHourly(new Date(Date.now() + 31 * 60 * 1000));
    expect(result.rechecked).toBe(1);
    expect(result.results.paid).toBe(1);
    expect((await Payment.findById(payment._id)).status).toBe("paid");
  });

  test("hourly: expires a checkout Bachs expired", async () => {
    const res = await api.post("/api/payments/checkout", { leaseId: stack.lease._id, period: "2027-01-01" }, stack.tenantToken);
    const payment = await Payment.findById(res.body.data._id);
    bachs.state.checkouts.get(payment.bachsCheckoutId).status = "expired";
    await runHourly(new Date(Date.now() + 61 * 60 * 1000));
    expect((await Payment.findById(payment._id)).status).toBe("expired");
  });

  test("daily: a payment that doesn't match its charge, and an unrecorded payout, are emailed to the admins", async () => {
    const payment = await pay("2027-01-01");
    // Bachs now reports a different amount for the charge.
    bachs.state.charges.get(payment.bachsChargeId).amount = 100;
    bachs.state.payouts.set(payment.landlordAccountId, [
      { payoutId: "wd_missing", status: "completed", amount: 6729166, createdAt: new Date(), completedAt: new Date() },
    ]);
    transporter.sendMail.mockClear();

    const result = await runDaily();
    expect(result.differences).toEqual(
      expect.arrayContaining([
        expect.stringMatching(new RegExp(`^${payment.reference}: .*amount`)),
        "payout wd_missing (completed) has no webhook record",
      ]),
    );
    const alert = transporter.sendMail.mock.calls.find(([m]) => m.to === "admin@rentsafe.test");
    expect(alert[0].subject).toMatch(/Reconciliation found 2 difference/);
  });

  test("daily: nothing to report, no email", async () => {
    await pay("2027-01-01");
    transporter.sendMail.mockClear();
    const result = await runDaily();
    expect(result.differences).toEqual([]);
    expect(transporter.sendMail).not.toHaveBeenCalled();
  });
});
