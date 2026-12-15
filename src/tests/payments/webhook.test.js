require("../helpers/mocks");
const { api } = require("../helpers/request");
const app = require("../../../src/app");
const transporter = require("../../../src/config/email");
const Lease = require("../../../src/models/Lease");
const User = require("../../../src/models/User");
const Payment = require("../../../src/models/Payment");
const PaymentAudit = require("../../../src/models/PaymentAudit");
const WebhookEvent = require("../../../src/models/WebhookEvent");
const Payout = require("../../../src/models/Payout");
const LandlordDebt = require("../../../src/models/LandlordDebt");
const provider = require("../../../src/payments/providers/bachs.provider");
const { createFullStack } = require("../factories");
const { createFakeBachs, deliver, sign, event, checkoutCompleted, transferCreated } = require("../helpers/fakeBachs");

let stack;
let bachs;
let payment;

const reload = () => Payment.findById(payment._id);
const sentTo = (to) => transporter.sendMail.mock.calls.filter(([m]) => m.to === to).map(([m]) => m.subject);

beforeEach(async () => {
  bachs = createFakeBachs();
  stack = await createFullStack();
  await User.create({
    name: "Ops Admin",
    email: "admin@rentsafe.test",
    phone: "08000000009",
    password: "Admin@Test1",
    role: "admin",
    isVerified: true,
    accountStatus: "Active",
  });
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
  const res = await api.post("/api/payments/checkout", { leaseId: stack.lease._id, period: "2027-01-01" }, stack.tenantToken);
  payment = await Payment.findById(res.body.data._id);
});

describe("signature and replay", () => {
  test("a valid, signed checkout.completed marks the payment paid", async () => {
    const charge = bachs.pay(payment.bachsCheckoutId);
    const res = await deliver(app, checkoutCompleted(payment, charge.chargeId));
    expect(res.status).toBe(200);
    const paid = await reload();
    expect(paid.status).toBe("paid");
    expect(paid.bachsChargeId).toBe(charge.chargeId);
    expect(paid.amounts.bachsFee).toBe(7100); // recorded from the charge
    expect(paid.method).toBe("bank_transfer");
    expect(provider.getCharge).toHaveBeenCalledWith(charge.chargeId); // re-fetched, not trusted
    expect(await PaymentAudit.countDocuments({ payment: payment._id, event: "PAYMENT_PAID" })).toBe(1);
  });

  test("401 — unsigned", async () => {
    const charge = bachs.pay(payment.bachsCheckoutId);
    const res = await deliver(app, checkoutCompleted(payment, charge.chargeId), { signature: null });
    expect(res.status).toBe(401);
    expect((await reload()).status).toBe("pending");
    expect(await WebhookEvent.countDocuments()).toBe(0);
  });

  test("401 — bad signature", async () => {
    const evt = checkoutCompleted(payment, bachs.pay(payment.bachsCheckoutId).chargeId);
    const res = await deliver(app, evt, { signature: sign(JSON.stringify(evt), { secret: "not-the-secret" }) });
    expect(res.status).toBe(401);
    expect((await reload()).status).toBe("pending");
  });

  test("401 — stale timestamp", async () => {
    const evt = checkoutCompleted(payment, bachs.pay(payment.bachsCheckoutId).chargeId);
    const old = Math.floor(Date.now() / 1000) - 600;
    const res = await deliver(app, evt, { signature: sign(JSON.stringify(evt), { timestamp: old }) });
    expect(res.status).toBe(401);
  });

  test("a replayed event is a 200 no-op", async () => {
    const evt = checkoutCompleted(payment, bachs.pay(payment.bachsCheckoutId).chargeId);
    expect((await deliver(app, evt)).status).toBe(200);
    const again = await deliver(app, evt);
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(true);
    expect(provider.getCharge).toHaveBeenCalledTimes(1);
    expect(await PaymentAudit.countDocuments({ payment: payment._id, event: "PAYMENT_PAID" })).toBe(1);
  });

  test("a delivery that failed is processed again on retry", async () => {
    const evt = checkoutCompleted(payment, bachs.pay(payment.bachsCheckoutId).chargeId);
    provider.getCharge.mockRejectedValueOnce(new provider.BachsError("timeout", { transient: true }));
    expect((await deliver(app, evt)).status).toBe(500);
    expect((await reload()).status).toBe("pending");
    expect((await deliver(app, evt)).status).toBe(200);
    expect((await reload()).status).toBe("paid");
  });

  test("400 — not a Bachs event", async () => {
    expect((await deliver(app, null, { raw: JSON.stringify({ id: "nope", type: "x" }) })).status).toBe(400);
    expect((await deliver(app, null, { raw: "{not json" })).status).toBe(400);
  });
});

describe("re-checking the charge", () => {
  test("amount mismatch: not paid, admin alerted", async () => {
    const charge = bachs.pay(payment.bachsCheckoutId, { amount: 100 });
    const res = await deliver(app, checkoutCompleted(payment, charge.chargeId));
    expect(res.status).toBe(200);
    expect(res.body.result).toBe("rejected: amount");
    expect((await reload()).status).toBe("pending");
    expect(await PaymentAudit.countDocuments({ payment: payment._id, event: "PAYMENT_VERIFICATION_FAILED" })).toBe(1);
    expect(sentTo("admin@rentsafe.test")).toContain("[RentSafe payments] Payment didn't match");
  });

  test.each([
    ["currency", { currency: "USD" }],
    ["amount paid", { amountPaid: 100 }],
    ["platform fee", { platformFee: 1 }],
    ["landlord share", { destinationAmount: 1 }],
    ["reference", { reference: "RS-PAY-OTHER" }],
    ["payment id", { paymentId: "64b000000000000000000000" }],
    ["status", { status: "pending" }],
  ])("%s mismatch is rejected", async (problem, overrides) => {
    const charge = bachs.pay(payment.bachsCheckoutId, overrides);
    const res = await deliver(app, checkoutCompleted(payment, charge.chargeId));
    expect(res.body.result).toMatch(new RegExp(`^rejected: .*${problem}`));
    expect((await reload()).status).toBe("pending");
  });

  test("unknown paymentId is rejected", async () => {
    const charge = bachs.pay(payment.bachsCheckoutId);
    const evt = checkoutCompleted({ ...payment.toObject(), _id: "64b000000000000000000000" }, charge.chargeId);
    const res = await deliver(app, evt);
    expect(res.body.result).toBe("rejected: unknown payment");
    expect((await reload()).status).toBe("pending");
  });

  test("checkout.completed without payment_status paid is ignored", async () => {
    const res = await deliver(app, checkoutCompleted(payment, null, "unpaid"));
    expect(res.body.result).toMatch(/^ignored/);
    expect((await reload()).status).toBe("pending");
    expect(provider.getCharge).not.toHaveBeenCalled();
  });

  test("transfer to the wrong destination is flagged", async () => {
    const charge = bachs.pay(payment.bachsCheckoutId);
    await deliver(app, checkoutCompleted(payment, charge.chargeId));
    payment = await reload();
    const res = await deliver(app, transferCreated(payment, { destination: "acct_someone_else" }));
    expect(res.body.result).toBe("rejected: destination account");
    expect((await reload()).transferredAt).toBeNull();
    expect(sentTo("admin@rentsafe.test")).toContain("[RentSafe payments] Landlord share went to the wrong place");

    const ok = await deliver(app, transferCreated(payment));
    expect(ok.body.result).toBe("recorded");
    expect((await reload()).transferredAt).toBeInstanceOf(Date);
  });
});

describe("transitions", () => {
  const payIt = async () => {
    const charge = bachs.pay(payment.bachsCheckoutId);
    await deliver(app, checkoutCompleted(payment, charge.chargeId));
    payment = await reload();
    return charge;
  };
  const payoutPaid = (extra = {}) =>
    event(
      "payout.paid",
      { withdrawal_id: `wd_${Date.now()}`, amount: "67291.66", withdrawal_fee: "50.00", ...extra },
      { account: payment.landlordAccountId },
    );

  test("pending → paid → paid_out on payout.paid", async () => {
    await payIt();
    await deliver(app, transferCreated(payment));
    const res = await deliver(app, payoutPaid());
    expect(res.body.result).toBe("paid out 1");
    expect((await reload()).status).toBe("paid_out");
    expect(await Payout.countDocuments({ status: "completed" })).toBe(1);
  });

  test("out of order: a late checkout.expired never undoes a payment", async () => {
    await payIt();
    const res = await deliver(
      app,
      event("checkout.expired", { checkout_id: payment.bachsCheckoutId, metadata: { paymentId: String(payment._id) } }),
    );
    expect(res.status).toBe(200);
    expect((await reload()).status).toBe("paid");
  });

  test("out of order: payout.paid before checkout.completed leaves the payment alone", async () => {
    await deliver(app, payoutPaid());
    expect((await reload()).status).toBe("pending");
    await payIt();
    expect((await reload()).status).toBe("paid");
  });

  test("checkout.expired is confirmed with Bachs, then the payment expires", async () => {
    bachs.state.checkouts.get(payment.bachsCheckoutId).status = "expired";
    await deliver(app, event("checkout.expired", { checkout_id: payment.bachsCheckoutId, metadata: { paymentId: String(payment._id) } }));
    expect((await reload()).status).toBe("expired");
  });

  test("checkout.expired while Bachs still shows it open changes nothing", async () => {
    await deliver(app, event("checkout.expired", { checkout_id: payment.bachsCheckoutId, metadata: { paymentId: String(payment._id) } }));
    expect((await reload()).status).toBe("pending");
  });

  test("a won dispute goes back to the state before it", async () => {
    const charge = await payIt();
    await deliver(app, transferCreated(payment));
    await deliver(app, payoutPaid());
    expect((await reload()).status).toBe("paid_out");

    await deliver(app, event("dispute.created", { dispute_id: "dp_1", charge_id: charge.chargeId, reason: "fraudulent" }));
    expect((await reload()).status).toBe("disputed");
    const subjects = sentTo("admin@rentsafe.test");
    expect(subjects).toContain("[RentSafe payments] Rent payment disputed");
    const alert = transporter.sendMail.mock.calls.find(([m]) => m.subject.includes("disputed"))[0].html;
    expect(alert).toContain("/evidence"); // the evidence package
    expect(alert).toContain("/receipt");

    await deliver(app, event("dispute.won", { dispute_id: "dp_1", charge_id: charge.chargeId }));
    const after = await reload();
    expect(after.status).toBe("paid_out");
    expect(after.dispute.status).toBe("won");
  });

  test("a lost dispute is recorded as owed by the landlord", async () => {
    const charge = await payIt();
    await deliver(app, event("dispute.created", { dispute_id: "dp_2", charge_id: charge.chargeId }));
    await deliver(app, event("dispute.lost", { dispute_id: "dp_2", charge_id: charge.chargeId }));
    expect((await reload()).status).toBe("dispute_lost");
    const debt = await LandlordDebt.findOne({ sourcePayment: payment._id });
    expect(debt).toMatchObject({ reason: "dispute_lost", amount: 6729166, remaining: 6729166, status: "open" });
    expect(debt.description).toMatch(/^lost dispute for /);
  });

  test("payout.failed emails the landlord and alerts the admin", async () => {
    await payIt();
    const res = await deliver(
      app,
      event("payout.failed", { withdrawal_id: "wd_f1", error: "Account closed" }, { account: payment.landlordAccountId }),
    );
    expect(res.body.result).toBe("recorded");
    expect(sentTo(stack.landlord.email)).toContain("A payout to your bank failed");
    expect(sentTo("admin@rentsafe.test")).toContain("[RentSafe payments] Payout failed");
    expect((await reload()).status).toBe("paid"); // the money stays in their balance
  });

  test("every transition is audited", async () => {
    await payIt();
    await deliver(app, transferCreated(payment));
    await deliver(app, payoutPaid());
    const events = (await PaymentAudit.find({ payment: payment._id }).sort({ createdAt: 1 })).map((a) => a.event);
    expect(events).toEqual(
      expect.arrayContaining(["PAYMENT_CREATED", "CHECKOUT_CREATED", "PAYMENT_PAID", "SHARE_TRANSFERRED", "PAYMENT_PAID_OUT"]),
    );
  });

  test("PaymentAudit is append-only", async () => {
    const entry = await PaymentAudit.findOne({ payment: payment._id });
    await expect(PaymentAudit.updateOne({ _id: entry._id }, { $set: { event: "X" } })).rejects.toThrow();
    await expect(PaymentAudit.deleteOne({ _id: entry._id })).rejects.toThrow();
  });
});
