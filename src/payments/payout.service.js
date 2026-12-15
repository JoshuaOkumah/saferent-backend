// Landlord payout accounts: the Bachs connected account rent is paid into,
// the bank it pays out to, and when payouts may run.
//
// Bachs doesn't verify bank details, so RentSafe does:
//  1. A new account starts on a manual payout schedule (nothing pays out).
//  2. When Bachs reports a destination approved, RentSafe reads it back and
//     compares the bank's own name for the account with the landlord's.
//     No name from the bank, or a different one, never verifies.
//  3. The landlord confirms the bank-verified name is theirs.
//  4. Only then is the account verified, and only a verified account past
//     any hold is switched to daily payouts (16:00 UTC).
// Status changes come from webhooks and the landlord's confirmation, never
// from the landlord returning to RentSafe from Bachs's page.

const PayoutAccount = require("../models/PayoutAccount");
const User = require("../models/User");
const ApiError = require("../utils/ApiError");
const { generateOTP, hashOTP, verifyOTP } = require("../utils/otp");
const provider = require("./providers/bachs.provider");
const { paymentsConfig } = require("./config");
const { recordPaymentAudit } = require("./audit");
const { namesMatch } = require("./names");
const notify = require("./notify");

const HOLD_MS = 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;
const CHANGE_WINDOW_MS = 24 * 60 * 60 * 1000;

const PAYOUT_ACCOUNT_REQUIRED = "Set up your payout account in Settings first. Rent is paid into it.";

// ─── Reading ──────────────────────────────────────────────────────────────────

/** What the landlord sees in Settings. No ids, no full numbers. */
const viewOf = (account) => {
  if (!account) return { status: "not_started" };
  const held = account.payoutsHeldUntil && account.payoutsHeldUntil > new Date() ? account.payoutsHeldUntil : null;
  return {
    status: account.status,
    bankName: account.bankName,
    last4: account.last4,
    accountName: account.accountName,
    nameCheck: account.nameCheck,
    verifiedAt: account.verifiedAt,
    payoutsHeldUntil: held,
    payoutSchedule: account.payoutSchedule,
  };
};

const getPayoutAccount = async (landlordId) => viewOf(await PayoutAccount.findOne({ landlord: landlordId }));

/** Onboarding, lease creation and renewals need a verified payout account. */
const assertPayoutVerified = async (landlordId, session = null) => {
  const account = await PayoutAccount.findOne({ landlord: landlordId }).session(session);
  if (!account || account.status !== "verified") throw new ApiError(400, PAYOUT_ACCOUNT_REQUIRED);
  return account;
};

// ─── Setup ────────────────────────────────────────────────────────────────────

const splitName = (name) => {
  const parts = String(name || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return { firstName: parts[0] || "Landlord", lastName: parts.slice(1).join(" ") || parts[0] || "Landlord" };
};

const settingsUrl = (path = "") => `${paymentsConfig().returnUrl}/app/settings${path}`;

/**
 * Create the landlord's Bachs account if missing (payouts held from the
 * start), then return a fresh link to add their bank. Links expire in
 * minutes, so one is made only on request.
 *
 * A landlord whose account has ever been verified must use the bank-change
 * flow (password and emailed code) instead, unless that flow has just
 * authorized a change.
 */
const setupPayoutAccount = async (landlordId, ctx) => {
  const landlord = await User.findById(landlordId).select("name email role");
  if (!landlord || landlord.role !== "landlord") throw new ApiError(403, "Only landlords have payout accounts");

  let account = await PayoutAccount.findOne({ landlord: landlordId });
  if (account) {
    const changeOpen =
      account.status === "pending" &&
      account.bankChange.authorizedAt &&
      Date.now() - account.bankChange.authorizedAt.getTime() < CHANGE_WINDOW_MS;
    if (account.verifiedAt && !changeOpen) {
      throw new ApiError(409, "Your payout account is set up. To use a different bank, change your payout account.");
    }
    if (account.status === "disabled") {
      throw new ApiError(409, "Payouts are turned off for your account. Contact RentSafe support.");
    }
  } else {
    const { firstName, lastName } = splitName(landlord.name);
    const { accountId } = await provider.createLandlordAccount({
      landlordId: String(landlord._id),
      email: landlord.email,
      firstName,
      lastName,
      displayName: landlord.name,
    });
    // Nothing pays out until the bank is verified and confirmed.
    await provider.setPayoutSchedule({ accountId, mode: "manual" });
    try {
      account = await PayoutAccount.create({ landlord: landlordId, bachsAccountId: accountId, payoutSchedule: "manual" });
    } catch (err) {
      if (err.code !== 11000) throw err;
      account = await PayoutAccount.findOne({ landlord: landlordId }); // a parallel request created it
    }
    await recordPaymentAudit(
      {
        event: "PAYOUT_ACCOUNT_CREATED",
        payoutAccount: account._id,
        landlord: landlordId,
        after: { status: "pending", payoutSchedule: "manual" },
      },
      ctx,
    );
  }

  // Adding another bank: forget the last check (e.g. a bank that gave no name),
  // so the account reads "no bank yet" until the new one is checked.
  if (account.status === "pending" && (account.nameCheck || account.pendingDestinationId)) {
    account =
      (await PayoutAccount.findOneAndUpdate(
        { _id: account._id, status: "pending" },
        { $set: { nameCheck: null, nameCheckedAt: null, pendingDestinationId: null } },
        { new: true },
      )) || account;
  }

  const link = await provider.createPayoutSetupLink({
    accountId: account.bachsAccountId,
    returnUrl: settingsUrl("?payouts=returned"),
    refreshUrl: settingsUrl("?payouts=expired"),
  });
  await recordPaymentAudit({ event: "PAYOUT_SETUP_LINK_CREATED", payoutAccount: account._id, landlord: landlordId }, ctx);
  return { url: link.url, expiresAt: link.expiresAt, account: viewOf(account) };
};

// ─── The bank check (from payout_destination.approved) ───────────────────────

/**
 * Read an approved destination back from Bachs and compare the bank's name
 * for it with the landlord's. Never trusts the webhook payload's details.
 * Returns a short result for the webhook log.
 */
const checkDestination = async ({ accountId, destinationId }, ctx) => {
  const account = await PayoutAccount.findOne({ bachsAccountId: accountId });
  if (!account) return "ignored: unknown account";
  if (account.status === "disabled") return "ignored: account disabled";

  // A destination appearing on a verified account outside the bank-change
  // flow didn't come through RentSafe: don't use it, alert.
  if (account.status === "verified") {
    const changeOpen = account.bankChange.authorizedAt && Date.now() - account.bankChange.authorizedAt.getTime() < CHANGE_WINDOW_MS;
    if (!changeOpen) {
      await recordPaymentAudit(
        { event: "PAYOUT_DESTINATION_UNEXPECTED", payoutAccount: account._id, landlord: account.landlord, metadata: { destinationId } },
        ctx,
      );
      await notify.alertAdmins("Unexpected payout destination", [
        `A payout destination was added to landlord ${account.landlord} outside RentSafe's bank-change flow.`,
        `Bachs account ${accountId}, destination ${destinationId}. It has not been used.`,
      ]);
      return "rejected: destination added outside the bank-change flow";
    }
  }

  const destination = await provider.getPayoutDestination({ accountId, destinationId });
  if (destination.type !== "bank_account" || destination.currency !== "NGN" || !destination.isUsable) {
    return "ignored: not a usable NGN bank account";
  }

  const landlord = await User.findById(account.landlord).select("name");
  const before = { status: account.status, nameCheck: account.nameCheck };
  let nameCheck;
  let status;
  if (!destination.accountName) {
    nameCheck = "unavailable"; // the bank didn't give a name: never verified
    status = "pending";
  } else if (namesMatch(destination.accountName, landlord && landlord.name)) {
    nameCheck = "match";
    status = "awaiting_confirmation";
  } else {
    nameCheck = "mismatch";
    status = "name_mismatch";
  }

  const updated = await PayoutAccount.findOneAndUpdate(
    { _id: account._id, status: account.status },
    {
      $set: {
        status,
        nameCheck,
        nameCheckedAt: new Date(),
        pendingDestinationId: destination.destinationId,
        bankName: destination.bankName,
        last4: destination.last4,
        accountName: destination.accountName,
      },
    },
    { new: true },
  );
  if (!updated) return "ignored: account changed while checking";

  await recordPaymentAudit(
    {
      event: "PAYOUT_DESTINATION_CHECKED",
      payoutAccount: account._id,
      landlord: account.landlord,
      before,
      after: { status, nameCheck },
      metadata: { destinationId: destination.destinationId, bankName: destination.bankName, last4: destination.last4 },
    },
    ctx,
  );

  if (status === "name_mismatch") {
    await notify.alertAdmins("Payout account name mismatch", [
      `The bank's name for landlord ${account.landlord}'s payout account doesn't match their RentSafe name.`,
      `Bank holder name: ${destination.accountName}. RentSafe name: ${landlord ? landlord.name : "(unknown)"}.`,
      "Rent collection is blocked for this landlord until it's resolved.",
    ]);
  }
  return `checked: ${nameCheck}`;
};

// ─── The landlord's confirmation ─────────────────────────────────────────────

/**
 * The landlord confirms the bank-verified name ("Payouts go to CHUKWUMA
 * NWOSU, GTBank ••••1234") is theirs. Makes the destination the default on
 * Bachs, verifies the account, and starts daily payouts unless held.
 */
const confirmPayoutAccount = async (landlordId, ctx) => {
  const account = await PayoutAccount.findOne({ landlord: landlordId });
  if (!account || account.status !== "awaiting_confirmation" || !account.pendingDestinationId) {
    throw new ApiError(409, "There's no payout account waiting for your confirmation.");
  }

  await provider.setDefaultPayoutDestination({ accountId: account.bachsAccountId, destinationId: account.pendingDestinationId });

  const now = new Date();
  const verified = await PayoutAccount.findOneAndUpdate(
    { _id: account._id, status: "awaiting_confirmation", pendingDestinationId: account.pendingDestinationId },
    {
      $set: {
        status: "verified",
        verifiedAt: now,
        bachsDestinationId: account.pendingDestinationId,
        pendingDestinationId: null,
        "bankChange.authorizedAt": null,
      },
    },
    { new: true },
  );
  if (!verified) throw new ApiError(409, "Your payout account changed. Check it again.");

  await recordPaymentAudit(
    {
      event: "PAYOUT_ACCOUNT_VERIFIED",
      payoutAccount: account._id,
      landlord: landlordId,
      before: { status: "awaiting_confirmation" },
      after: { status: "verified" },
      metadata: { bankName: verified.bankName, last4: verified.last4 },
    },
    ctx,
  );

  await startDailyPayoutsIfAllowed(verified, ctx);
  return viewOf(await PayoutAccount.findById(account._id));
};

// ─── Payout schedule ─────────────────────────────────────────────────────────

const isHeld = (account, now = new Date()) => Boolean(account.payoutsHeldUntil && account.payoutsHeldUntil > now);

/** Daily payouts only for a verified account past its hold; never otherwise. */
const startDailyPayoutsIfAllowed = async (account, ctx) => {
  if (account.status !== "verified" || isHeld(account) || account.payoutSchedule === "daily") return false;
  await provider.setPayoutSchedule({ accountId: account.bachsAccountId, mode: "daily" });
  const updated = await PayoutAccount.findOneAndUpdate(
    { _id: account._id, status: "verified" },
    { $set: { payoutSchedule: "daily" } },
    { new: true },
  );
  if (!updated) {
    // It stopped being verified meanwhile: hold again.
    await provider.setPayoutSchedule({ accountId: account.bachsAccountId, mode: "manual" });
    return false;
  }
  await recordPaymentAudit(
    {
      event: "PAYOUTS_STARTED",
      payoutAccount: account._id,
      landlord: account.landlord,
      before: { payoutSchedule: "manual" },
      after: { payoutSchedule: "daily" },
    },
    ctx,
  );
  return true;
};

/** Hold payouts on Bachs first, then record it: the safe order. */
const holdPayouts = async (account, ctx, reason) => {
  await provider.setPayoutSchedule({ accountId: account.bachsAccountId, mode: "manual" });
  if (account.payoutSchedule !== "manual") {
    await PayoutAccount.updateOne({ _id: account._id }, { $set: { payoutSchedule: "manual" } });
    await recordPaymentAudit(
      {
        event: "PAYOUTS_HELD",
        payoutAccount: account._id,
        landlord: account.landlord,
        before: { payoutSchedule: account.payoutSchedule },
        after: { payoutSchedule: "manual" },
        metadata: { reason },
      },
      ctx,
    );
  }
};

/**
 * Hourly: restore daily payouts for accounts that are verified and past
 * payoutsHeldUntil. Never for name_mismatch, disabled or anything else.
 */
const restoreDailyPayouts = async (now = new Date()) => {
  const due = await PayoutAccount.find({
    status: "verified",
    payoutSchedule: "manual",
    $or: [{ payoutsHeldUntil: null }, { payoutsHeldUntil: { $lte: now } }],
  });
  let restored = 0;
  for (const account of due) {
    try {
      if (await startDailyPayoutsIfAllowed(account, { actorRole: "system" })) restored += 1;
    } catch (err) {
      console.error(`[payments] Couldn't restore payouts for payout account ${account._id}: ${err.message}`);
    }
  }
  return restored;
};

// ─── Changing the payout bank ────────────────────────────────────────────────

/** Step 1: the landlord's password; emails a 6-digit code. */
const requestBankChange = async (landlordId, password, ctx) => {
  const account = await PayoutAccount.findOne({ landlord: landlordId });
  if (!account || !account.verifiedAt) throw new ApiError(409, "Set up your payout account first.");

  const landlord = await User.findById(landlordId).select("+password email");
  if (!landlord.password) {
    throw new ApiError(400, "Your account has no password. Set one in Settings before changing your payout account.");
  }
  if (typeof password !== "string" || !(await landlord.comparePassword(password))) {
    await recordPaymentAudit({ event: "BANK_CHANGE_PASSWORD_FAILED", payoutAccount: account._id, landlord: landlordId }, ctx);
    throw new ApiError(400, "Your password is incorrect");
  }

  const code = generateOTP();
  await PayoutAccount.updateOne(
    { _id: account._id },
    {
      $set: {
        "bankChange.codeHash": await hashOTP(code),
        "bankChange.codeExpiresAt": new Date(Date.now() + CODE_TTL_MS),
        "bankChange.attempts": 0,
      },
    },
  );
  await recordPaymentAudit({ event: "BANK_CHANGE_CODE_SENT", payoutAccount: account._id, landlord: landlordId }, ctx);
  await notify.sendBankChangeCode(landlord.email, code);
  return { sentTo: landlord.email, expiresInMinutes: CODE_TTL_MS / 60000 };
};

/**
 * Step 2: the code. Holds payouts for 24 hours, emails a "your payout account
 * was changed" notice at once, and returns a link to add the new bank. The
 * account is unverified until the new bank passes the name check and the
 * landlord confirms it.
 */
const confirmBankChange = async (landlordId, code, ctx) => {
  const account = await PayoutAccount.findOne({ landlord: landlordId }).select(
    "+bankChange.codeHash +bankChange.codeExpiresAt +bankChange.attempts",
  );
  const change = account && account.bankChange;
  if (!change || !change.codeHash || !change.codeExpiresAt || change.codeExpiresAt < new Date()) {
    throw new ApiError(400, "This code has expired. Ask for a new one.");
  }
  if (change.attempts >= MAX_CODE_ATTEMPTS) {
    throw new ApiError(429, "Too many wrong codes. Ask for a new one.");
  }
  const ok = typeof code === "string" && /^\d{6}$/.test(code) && (await verifyOTP(code, change.codeHash));
  if (!ok) {
    await PayoutAccount.updateOne({ _id: account._id }, { $inc: { "bankChange.attempts": 1 } });
    await recordPaymentAudit({ event: "BANK_CHANGE_CODE_FAILED", payoutAccount: account._id, landlord: landlordId }, ctx);
    throw new ApiError(400, "That code isn't right");
  }

  // Hold first (on Bachs), then record the change.
  await provider.setPayoutSchedule({ accountId: account.bachsAccountId, mode: "manual" });
  const now = new Date();
  const heldUntil = new Date(now.getTime() + HOLD_MS);
  const before = { status: account.status, bankName: account.bankName, last4: account.last4 };
  await PayoutAccount.updateOne(
    { _id: account._id },
    {
      $set: {
        status: "pending",
        payoutSchedule: "manual",
        payoutsHeldUntil: heldUntil,
        pendingDestinationId: null,
        nameCheck: null,
        "bankChange.codeHash": null,
        "bankChange.codeExpiresAt": null,
        "bankChange.attempts": 0,
        "bankChange.authorizedAt": now,
      },
    },
  );
  await recordPaymentAudit(
    {
      event: "BANK_CHANGE_AUTHORIZED",
      payoutAccount: account._id,
      landlord: landlordId,
      before,
      after: { status: "pending", payoutSchedule: "manual", payoutsHeldUntil: heldUntil },
    },
    ctx,
  );

  const landlord = await User.findById(landlordId).select("email");
  await notify.sendPayoutAccountChanged(landlord.email, heldUntil);

  const link = await provider.createPayoutSetupLink({
    accountId: account.bachsAccountId,
    returnUrl: settingsUrl("?payouts=returned"),
    refreshUrl: settingsUrl("?payouts=expired"),
  });
  return { url: link.url, expiresAt: link.expiresAt, payoutsHeldUntil: heldUntil };
};

// ─── Account status (account.updated / capability.updated) ───────────────────

/**
 * Re-read the account from Bachs (never trusting the payload) and disable or
 * re-enable it with its payouts capability.
 */
const syncAccountStatus = async (accountId, ctx) => {
  const account = await PayoutAccount.findOne({ bachsAccountId: accountId });
  if (!account) return "ignored: unknown account";
  const remote = await provider.getAccount(accountId);
  const usable = remote.isActive && remote.payoutsStatus === "active";

  if (!usable && account.status !== "disabled") {
    await PayoutAccount.updateOne(
      { _id: account._id },
      { $set: { status: "disabled", statusBeforeDisabled: account.status, payoutSchedule: "manual" } },
    );
    await recordPaymentAudit(
      {
        event: "PAYOUT_ACCOUNT_DISABLED",
        payoutAccount: account._id,
        landlord: account.landlord,
        before: { status: account.status },
        after: { status: "disabled" },
        metadata: { payoutsStatus: remote.payoutsStatus },
      },
      ctx,
    );
    await notify.alertAdmins("Payout account disabled", [
      `Bachs reports payouts ${remote.payoutsStatus || "unavailable"} for landlord ${account.landlord} (account ${accountId}).`,
      "Rent collection is blocked for this landlord.",
    ]);
    return "disabled";
  }
  if (usable && account.status === "disabled") {
    const restoredStatus = account.statusBeforeDisabled || "pending";
    await PayoutAccount.updateOne({ _id: account._id }, { $set: { status: restoredStatus, statusBeforeDisabled: null } });
    await recordPaymentAudit(
      {
        event: "PAYOUT_ACCOUNT_REENABLED",
        payoutAccount: account._id,
        landlord: account.landlord,
        before: { status: "disabled" },
        after: { status: restoredStatus },
      },
      ctx,
    );
    // Payouts stay manual; the hourly job restores them if it's verified and not held.
    return `re-enabled as ${restoredStatus}`;
  }
  return "unchanged";
};

module.exports = {
  PAYOUT_ACCOUNT_REQUIRED,
  getPayoutAccount,
  assertPayoutVerified,
  setupPayoutAccount,
  checkDestination,
  confirmPayoutAccount,
  requestBankChange,
  confirmBankChange,
  restoreDailyPayouts,
  holdPayouts,
  syncAccountStatus,
  viewOf,
  isHeld,
  HOLD_MS,
};
