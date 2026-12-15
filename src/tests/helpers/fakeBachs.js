// A stateful stand-in for Bachs, installed on the mocked provider
// (helpers/mocks.js must be required first). Holds accounts, destinations,
// checkouts and charges like Bachs would, so tests can pay a checkout, send a
// signed webhook and watch RentSafe re-read what it's told.

const crypto = require("crypto");
const request = require("supertest");
const provider = require("../../../src/payments/providers/bachs.provider");
const { koboToMajor } = require("../../../src/payments/money");

const createFakeBachs = () => {
  let seq = 0;
  const id = (prefix) => `${prefix}_fake${++seq}`;
  const state = {
    accounts: new Map(),
    destinations: new Map(),
    checkouts: new Map(),
    charges: new Map(),
    payouts: new Map(), // accountId → [payout]
    schedules: [], // every setPayoutSchedule call, in order
    defaults: [],
    refunds: [],
    recoveries: [],
  };

  provider.createLandlordAccount.mockImplementation(async ({ landlordId }) => {
    const accountId = id("acct");
    state.accounts.set(accountId, { landlordId, isActive: true, payoutsStatus: "active" });
    return { accountId };
  });
  provider.setPayoutSchedule.mockImplementation(async ({ accountId, mode }) => {
    state.schedules.push({ accountId, mode });
  });
  provider.createPayoutSetupLink.mockImplementation(async ({ accountId }) => ({
    url: `https://connect.sandbox.bachs.io/link/${accountId}/${++seq}`,
    expiresAt: new Date(Date.now() + 5 * 60 * 1000),
  }));
  provider.getAccount.mockImplementation(async (accountId) => {
    const a = state.accounts.get(accountId) || { isActive: true, payoutsStatus: "active" };
    return { accountId, isActive: a.isActive, payoutsStatus: a.payoutsStatus };
  });
  provider.getPayoutDestination.mockImplementation(async ({ accountId, destinationId }) => {
    const d = state.destinations.get(destinationId);
    if (!d || d.accountId !== accountId) throw new provider.BachsError("No such destination", { status: 404 });
    return {
      destinationId,
      type: "bank_account",
      currency: "NGN",
      status: "approved",
      isUsable: true,
      isDefault: false,
      accountName: d.accountName,
      bankName: d.bankName,
      bankCode: d.bankCode,
      last4: d.last4,
    };
  });
  provider.setDefaultPayoutDestination.mockImplementation(async (args) => {
    state.defaults.push(args);
  });
  provider.createCheckout.mockImplementation(async (args) => {
    const checkoutId = id("chk");
    state.checkouts.set(checkoutId, {
      ...args,
      checkoutId,
      status: "open",
      paymentStatus: "unpaid",
      chargeId: null,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    return {
      checkoutId,
      checkoutUrl: `https://checkout.sandbox.bachs.io/c/${checkoutId}`,
      expiresAt: state.checkouts.get(checkoutId).expiresAt,
    };
  });
  provider.getCheckout.mockImplementation(async (checkoutId) => {
    const c = state.checkouts.get(checkoutId);
    if (!c) throw new provider.BachsError("No such checkout", { status: 404 });
    return {
      checkoutId,
      status: c.status,
      paymentStatus: c.paymentStatus,
      chargeId: c.chargeId,
      paymentId: String(c.paymentId),
      platformFee: c.platformFeeKobo,
      expiresAt: c.expiresAt,
    };
  });
  provider.getCharge.mockImplementation(async (chargeId) => {
    const charge = state.charges.get(chargeId);
    if (!charge) throw new provider.BachsError("No such charge", { status: 404 });
    return { ...charge };
  });
  provider.refund.mockImplementation(async (args) => {
    const refundId = id("rf");
    state.refunds.push({ ...args, refundId });
    return { refundId, status: "pending" };
  });
  provider.recoverShare.mockImplementation(async (args) => {
    const transferId = id("tr");
    state.recoveries.push({ ...args, transferId });
    return { transferId, status: "succeeded" };
  });
  provider.listPayouts.mockImplementation(async ({ accountId }) => state.payouts.get(accountId) || []);

  /** A bank account added on Bachs's hosted page; accountName null = no name lookup. */
  const addDestination = (accountId, { accountName = "TEST LANDLORD", bankName = "Guaranty Trust Bank", last4 = "1234" } = {}) => {
    const destinationId = id("pd");
    state.destinations.set(destinationId, { accountId, accountName, bankName, bankCode: "058", last4 });
    return destinationId;
  };

  /** The tenant pays a checkout. `overrides` change what Bachs reports on the charge. */
  const pay = (checkoutId, overrides = {}) => {
    const c = state.checkouts.get(checkoutId);
    const chargeId = id("ch");
    const charge = {
      chargeId,
      status: "succeeded",
      currency: "NGN",
      amount: c.totalKobo,
      amountPaid: c.totalKobo,
      platformFee: c.platformFeeKobo,
      destinationAmount: c.totalKobo - c.platformFeeKobo,
      bachsFee: 7100,
      checkoutId,
      reference: c.reference,
      paymentId: String(c.paymentId),
      method: "bank_transfer",
      ...overrides,
    };
    state.charges.set(chargeId, charge);
    Object.assign(c, { status: "completed", paymentStatus: "paid", chargeId });
    return charge;
  };

  return { state, addDestination, pay };
};

// ─── Signed webhooks ──────────────────────────────────────────────────────────

const sign = (raw, { secret = process.env.BACHS_WEBHOOK_SECRET, timestamp = Math.floor(Date.now() / 1000) } = {}) => {
  const v1 = crypto.createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex");
  return `t=${timestamp},v1=${v1}`;
};

let eventSeq = 0;
const event = (type, data, extra = {}) => ({
  id: `evt_test${Date.now()}${++eventSeq}`,
  type,
  created_at: new Date().toISOString(),
  data,
  ...extra,
});

/** POST a Bachs event to the webhook, signed unless `signature` is given (null = unsigned). */
const deliver = (app, evt, { signature, raw } = {}) => {
  const body = raw !== undefined ? raw : JSON.stringify(evt);
  const req = request(app).post("/api/webhooks/bachs").set("Content-Type", "application/json");
  const header = signature === undefined ? sign(body) : signature;
  if (header !== null) req.set("X-Bachs-Signature-V2", header);
  return req.send(body);
};

/** checkout.completed as Bachs sends it for a paid checkout. */
const checkoutCompleted = (payment, chargeId, paymentStatus = "paid") =>
  event("checkout.completed", {
    checkout_id: payment.bachsCheckoutId,
    payment_status: paymentStatus,
    metadata: { paymentId: String(payment._id) },
    charge: { id: chargeId },
  });

const transferCreated = (payment, { destination = payment.landlordAccountId, amount = payment.amounts.landlordShare } = {}) =>
  event("transfer.created", {
    transfer_id: `tr_test${++eventSeq}`,
    destination,
    amount: koboToMajor(amount),
    currency: "NGN",
    kind: "payout",
    source_charge_id: payment.bachsChargeId,
  });

module.exports = { createFakeBachs, sign, event, deliver, checkoutCompleted, transferCreated };
