require("../helpers/mocks");
const { api } = require("../helpers/request");
const app = require("../../../src/app");
const transporter = require("../../../src/config/email");
const User = require("../../../src/models/User");
const PayoutAccount = require("../../../src/models/PayoutAccount");
const PaymentAudit = require("../../../src/models/PaymentAudit");
const provider = require("../../../src/payments/providers/bachs.provider");
const { restoreDailyPayouts, HOLD_MS } = require("../../../src/payments/payout.service");
const { runHourly } = require("../../../src/payments/reconcile.job");
const { getLandlordWithToken, createPayoutAccount } = require("../helpers/auth");
const { createFakeBachs, deliver, event } = require("../helpers/fakeBachs");

let bachs;
let landlord;
let token;

const sentTo = (to) => transporter.sendMail.mock.calls.filter(([m]) => m.to === to).map(([m]) => m);
const account = () => PayoutAccount.findOne({ landlord: landlord._id });
const approved = (accountId, destinationId) =>
  event("payout_destination.approved", { destination_id: destinationId }, { account: accountId });

beforeEach(async () => {
  bachs = createFakeBachs();
  ({ landlord, token } = await getLandlordWithToken({ name: "Chukwuma Nwosu", payoutAccount: null }));
  await User.create({
    name: "Ops Admin",
    email: "admin@rentsafe.test",
    phone: "08000000009",
    password: "Admin@Test1",
    role: "admin",
    isVerified: true,
    accountStatus: "Active",
  });
});

/** Setup → Bachs page → destination approved. Returns the Bachs account id. */
const setUpWithBank = async (bank = {}) => {
  const res = await api.post("/api/payments/payout-account/setup", {}, token);
  expect(res.status).toBe(200);
  const { bachsAccountId } = await account();
  const destinationId = bachs.addDestination(bachsAccountId, bank);
  const hook = await deliver(app, approved(bachsAccountId, destinationId));
  expect(hook.status).toBe(200);
  return { bachsAccountId, destinationId, hook };
};

describe("setting up a payout account", () => {
  test("GET before setup: not started", async () => {
    const res = await api.get("/api/payments/payout-account", token);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ status: "not_started" });
  });

  test("setup creates a held account and returns a fresh link", async () => {
    const res = await api.post("/api/payments/payout-account/setup", {}, token);
    expect(res.status).toBe(200);
    expect(res.body.data.url).toMatch(/^https:\/\/connect\.sandbox\.bachs\.io\//);
    expect(res.body.data.account.status).toBe("pending");

    const a = await account();
    expect(a.payoutSchedule).toBe("manual");
    expect(bachs.state.schedules).toEqual([{ accountId: a.bachsAccountId, mode: "manual" }]);
    expect(provider.createLandlordAccount).toHaveBeenCalledWith(expect.objectContaining({ firstName: "Chukwuma", lastName: "Nwosu" }));

    // Asking again makes a new link but never a second account.
    const again = await api.post("/api/payments/payout-account/setup", {}, token);
    expect(again.body.data.url).not.toBe(res.body.data.url);
    expect(provider.createLandlordAccount).toHaveBeenCalledTimes(1);
  });

  test("returning from Bachs changes nothing: only webhooks do", async () => {
    await api.post("/api/payments/payout-account/setup", {}, token);
    expect((await api.get("/api/payments/payout-account", token)).body.data.status).toBe("pending");
  });

  test("tenants have no payout account", async () => {
    const tenant = await User.create({
      name: "T",
      email: "t@test.com",
      phone: "08000000002",
      password: "Tenant@Test1",
      role: "tenant",
      isVerified: true,
      accountStatus: "Active",
    });
    const { getTokenForUser } = require("../helpers/auth");
    expect((await api.post("/api/payments/payout-account/setup", {}, getTokenForUser(tenant))).status).toBe(403);
  });
});

describe("the bank name check", () => {
  test("a matching name waits for the landlord's confirmation, then verifies and starts daily payouts", async () => {
    const { bachsAccountId, destinationId, hook } = await setUpWithBank({
      accountName: "NWOSU CHUKWUMA",
      bankName: "Guaranty Trust Bank",
      last4: "1234",
    });
    expect(hook.body.result).toBe("checked: match");

    const view = (await api.get("/api/payments/payout-account", token)).body.data;
    expect(view).toMatchObject({
      status: "awaiting_confirmation",
      accountName: "NWOSU CHUKWUMA",
      bankName: "Guaranty Trust Bank",
      last4: "1234",
    });
    expect(JSON.stringify(view)).not.toMatch(/acct_|pd_/);

    // Not verified yet: no tenants, leases or renewals.
    expect((await api.post("/api/leases", {}, token)).status).toBe(400);

    expect((await api.post("/api/payments/payout-account/confirm", {}, token)).status).toBe(400); // must say yes
    const confirmed = await api.post("/api/payments/payout-account/confirm", { confirm: true }, token);
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.data).toMatchObject({ status: "verified", payoutSchedule: "daily" });

    expect(bachs.state.defaults).toEqual([{ accountId: bachsAccountId, destinationId }]);
    expect(bachs.state.schedules.map((s) => s.mode)).toEqual(["manual", "daily"]);
    expect(await PaymentAudit.countDocuments({ landlord: landlord._id, event: "PAYOUT_ACCOUNT_VERIFIED" })).toBe(1);
  });

  test("a different name is a mismatch: blocked, admin alerted, can't be confirmed", async () => {
    const { hook } = await setUpWithBank({ accountName: "EMEKA OKAFOR" });
    expect(hook.body.result).toBe("checked: mismatch");
    expect((await account()).status).toBe("name_mismatch");
    expect(sentTo("admin@rentsafe.test").map((m) => m.subject)).toContain("[RentSafe payments] Payout account name mismatch");
    expect((await api.post("/api/payments/payout-account/confirm", { confirm: true }, token)).status).toBe(409);
    expect(bachs.state.schedules.map((s) => s.mode)).toEqual(["manual"]);
  });

  test("no name from the bank is never verified", async () => {
    const { hook } = await setUpWithBank({ accountName: null });
    expect(hook.body.result).toBe("checked: unavailable");
    expect(await account()).toMatchObject({ status: "pending", nameCheck: "unavailable" });
    expect((await api.post("/api/payments/payout-account/confirm", { confirm: true }, token)).status).toBe(409);
  });

  test("adding another bank after no name forgets the old check until the new one arrives", async () => {
    await setUpWithBank({ accountName: null });
    const again = await api.post("/api/payments/payout-account/setup", {}, token);
    expect(again.status).toBe(200);
    expect(again.body.data.account).toMatchObject({ status: "pending", nameCheck: null });
    expect((await api.get("/api/payments/payout-account", token)).body.data.nameCheck).toBeNull();

    const { bachsAccountId } = await account();
    const destinationId = bachs.addDestination(bachsAccountId, { accountName: "CHUKWUMA NWOSU" });
    expect((await deliver(app, approved(bachsAccountId, destinationId))).body.result).toBe("checked: match");
    expect(await account()).toMatchObject({ status: "awaiting_confirmation", nameCheck: "match" });
  });

  test("the bank's details are read back from Bachs, never taken from the webhook", async () => {
    await setUpWithBank({ accountName: "CHUKWUMA NWOSU" });
    expect(provider.getPayoutDestination).toHaveBeenCalledTimes(1);
  });

  test("a destination added outside RentSafe to a verified account is refused", async () => {
    const { bachsAccountId } = await setUpWithBank({ accountName: "CHUKWUMA NWOSU" });
    await api.post("/api/payments/payout-account/confirm", { confirm: true }, token);
    const sneaky = bachs.addDestination(bachsAccountId, { accountName: "CHUKWUMA NWOSU", last4: "9999" });
    const res = await deliver(app, approved(bachsAccountId, sneaky));
    expect(res.body.result).toMatch(/^rejected/);
    expect(await account()).toMatchObject({ status: "verified", last4: "1234" });
  });

  test("a second setup after verification is refused (use the bank change)", async () => {
    await setUpWithBank({ accountName: "CHUKWUMA NWOSU" });
    await api.post("/api/payments/payout-account/confirm", { confirm: true }, token);
    expect((await api.post("/api/payments/payout-account/setup", {}, token)).status).toBe(409);
  });

  test("Bachs disabling payouts disables the account; re-enabling restores it, payouts stay held", async () => {
    const { bachsAccountId } = await setUpWithBank({ accountName: "CHUKWUMA NWOSU" });
    await api.post("/api/payments/payout-account/confirm", { confirm: true }, token);

    bachs.state.accounts.get(bachsAccountId).payoutsStatus = "inactive";
    await deliver(app, event("capability.updated", {}, { account: bachsAccountId }));
    expect(await account()).toMatchObject({ status: "disabled", payoutSchedule: "manual" });

    bachs.state.accounts.get(bachsAccountId).payoutsStatus = "active";
    await deliver(app, event("account.updated", {}, { account: bachsAccountId }));
    expect(await account()).toMatchObject({ status: "verified", payoutSchedule: "manual" });
  });
});

describe("changing the payout bank", () => {
  let bachsAccountId;

  beforeEach(async () => {
    ({ bachsAccountId } = await setUpWithBank({ accountName: "CHUKWUMA NWOSU", last4: "1234" }));
    await api.post("/api/payments/payout-account/confirm", { confirm: true }, token);
    transporter.sendMail.mockClear();
  });

  const codeFromEmail = () => {
    const mail = sentTo(landlord.email).find((m) => m.subject === "Your code to change your payout account");
    return mail.html.match(/>(\d{6})</)[1];
  };

  test("password, then the emailed code; holds payouts 24 h and emails a notice", async () => {
    expect((await api.post("/api/payments/payout-account/change/request", { password: "wrong" }, token)).status).toBe(400);
    const req = await api.post("/api/payments/payout-account/change/request", { password: "Landlord@Test1" }, token);
    expect(req.status).toBe(200);
    const code = codeFromEmail();

    expect(
      (await api.post("/api/payments/payout-account/change/confirm", { code: code === "000000" ? "111111" : "000000" }, token)).status,
    ).toBe(400);
    const before = Date.now();
    const res = await api.post("/api/payments/payout-account/change/confirm", { code }, token);
    expect(res.status).toBe(200);
    expect(res.body.data.url).toMatch(/^https:\/\//);

    const a = await account();
    expect(a.status).toBe("pending");
    expect(a.payoutSchedule).toBe("manual");
    expect(a.payoutsHeldUntil.getTime()).toBeGreaterThanOrEqual(before + HOLD_MS - 1000);
    expect(bachs.state.schedules.at(-1)).toEqual({ accountId: bachsAccountId, mode: "manual" });
    expect(sentTo(landlord.email).map((m) => m.subject)).toContain("Your payout account was changed");

    // Collection is blocked until the new bank is checked and confirmed.
    expect((await api.post("/api/leases", {}, token)).status).toBe(400);

    // The new bank, checked and confirmed: verified, but still held.
    const newDest = bachs.addDestination(bachsAccountId, { accountName: "CHUKWUMA NWOSU", last4: "5678" });
    await deliver(app, approved(bachsAccountId, newDest));
    const confirmed = await api.post("/api/payments/payout-account/confirm", { confirm: true }, token);
    expect(confirmed.body.data).toMatchObject({ status: "verified", last4: "5678", payoutSchedule: "manual" });
    expect(confirmed.body.data.payoutsHeldUntil).toBeTruthy();
  });

  test("a code is single-use and expires after 5 wrong tries", async () => {
    await api.post("/api/payments/payout-account/change/request", { password: "Landlord@Test1" }, token);
    const code = codeFromEmail();
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) await api.post("/api/payments/payout-account/change/confirm", { code: wrong }, token);
    expect((await api.post("/api/payments/payout-account/change/confirm", { code }, token)).status).toBe(429);
  });
});

describe("restoring daily payouts (hourly)", () => {
  const past = new Date(Date.now() - 60 * 1000);
  const future = new Date(Date.now() + 60 * 60 * 1000);

  test("only verified accounts on manual past their hold; never name_mismatch or disabled", async () => {
    const make = async (name, fields) => {
      const u = await User.create({
        name,
        email: `${name.replace(/\s/g, "").toLowerCase()}@test.com`,
        phone: "08000000003",
        password: "Landlord@Test1",
        role: "landlord",
        isVerified: true,
        accountStatus: "Active",
      });
      return createPayoutAccount(u._id, { payoutSchedule: "manual", ...fields });
    };
    const ready = await make("Ready Landlord", { status: "verified", payoutsHeldUntil: past });
    const neverHeld = await make("Never Held", { status: "verified", payoutsHeldUntil: null });
    const stillHeld = await make("Still Held", { status: "verified", payoutsHeldUntil: future });
    const mismatch = await make("Mismatch Landlord", { status: "name_mismatch", payoutsHeldUntil: past });
    const disabled = await make("Disabled Landlord", { status: "disabled", payoutsHeldUntil: past });
    const pending = await make("Pending Landlord", { status: "pending", payoutsHeldUntil: past });
    const awaiting = await make("Awaiting Landlord", { status: "awaiting_confirmation", payoutsHeldUntil: past });

    const result = await runHourly();
    expect(result.payoutsRestored).toBe(2);

    const daily = bachs.state.schedules
      .filter((s) => s.mode === "daily")
      .map((s) => s.accountId)
      .sort();
    expect(daily).toEqual([ready.bachsAccountId, neverHeld.bachsAccountId].sort());
    for (const a of [stillHeld, mismatch, disabled, pending, awaiting]) {
      expect((await PayoutAccount.findById(a._id)).payoutSchedule).toBe("manual");
    }
    // Running again changes nothing.
    expect(await restoreDailyPayouts()).toBe(0);
  });
});
