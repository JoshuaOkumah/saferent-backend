// The ONLY file that calls Bachs. Everything else in RentSafe goes through the
// functions exported here, and nothing outside src/payments imports this file.
//
// Field names are from docs.bachs.io (Connect: marketplace, onboarding,
// money movement, refunds and disputes, balances, payouts; webhooks; the
// payments API reference) and were checked against the sandbox on
// 14 Dec 2026: checkout sessions with transfer_data.destination,
// platform_fee and payment_method_types; GET /v1/payments/{id};
// GET /v1/checkout-sessions/{id}; payout destinations with the bank-resolved
// account_name; balance_settings.
//
// Money crosses this boundary as kobo integers on our side and decimal naira
// strings on Bachs's side. Keys, signatures and bank account numbers are never
// logged, and full account numbers never leave this file.

const crypto = require("crypto");
const ApiError = require("../../utils/ApiError");
const { paymentsConfig } = require("../config");
const { koboToMajor, majorToKobo } = require("../money");

const PAYOUT_HOUR_UTC = 16; // 17:00 in Lagos

// ─── HTTP ─────────────────────────────────────────────────────────────────────

class BachsError extends Error {
  constructor(message, { status = null, code = null, transient = false } = {}) {
    super(message);
    this.name = "BachsError";
    this.providerStatus = status;
    this.providerCode = code;
    this.transient = transient;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One call to Bachs. Retries only when it's safe:
 *  - GETs on a network error, 429 or 5xx;
 *  - POST/PATCH only on a network error or 429, and always with the same
 *    Idempotency-Key, so a lost response can't create a second resource.
 *    A 5xx on a write is never retried blindly: Bachs may have acted on it.
 */
const request = async (method, path, { body, accountId, idempotencyKey, retries = 2 } = {}) => {
  const config = paymentsConfig();
  if (!config.secretKey) throw new ApiError(503, "Payments aren't configured on this server");

  const headers = { Authorization: `Bearer ${config.secretKey}`, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (accountId) headers["X-Account-Id"] = accountId;
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const isRead = method === "GET";

  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(`${config.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(config.requestTimeoutMs),
      });
    } catch (err) {
      if (attempt < retries) {
        await sleep(300 * (attempt + 1));
        continue;
      }
      throw new BachsError(`Bachs unreachable: ${err.name}`, { transient: true });
    }

    const text = await response.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = {};
    }
    if (response.ok) return data;

    const retryable = response.status === 429 || (isRead && response.status >= 500);
    if (retryable && attempt < retries) {
      await sleep(300 * (attempt + 1));
      continue;
    }
    throw new BachsError(data.detail || data.message || `Bachs returned ${response.status}`, {
      status: response.status,
      code: data.error_code || null,
      transient: response.status === 429 || response.status >= 500,
    });
  }
};

const enc = encodeURIComponent;

// ─── Connected accounts and payout destinations ──────────────────────────────

/**
 * A payout-only connected account for a landlord. Every account is created
 * with the platform collecting fees and bearing losses, and no Bachs
 * dashboard; Bachs fixes these at creation.
 */
const ACCOUNT_RESPONSIBILITIES = Object.freeze({
  losses: { collector: "platform" },
  fees: { collector: "platform" },
});

const createLandlordAccount = async ({ landlordId, email, firstName, lastName, displayName }) => {
  const data = await request("POST", "/v1/accounts", {
    idempotencyKey: `rentsafe-account-${landlordId}`,
    body: {
      contact_email: email,
      first_name: firstName,
      last_name: lastName,
      display_name: displayName,
      country: "NG",
      entity_type: "individual",
      capabilities: { payouts: { requested: true } },
      responsibilities: ACCOUNT_RESPONSIBILITIES,
      dashboard: "none",
    },
  });
  if (!data.id) throw new BachsError("Bachs created no account id");
  return { accountId: data.id };
};

/** The hosted page where a landlord adds the bank account they're paid into. Expires in minutes. */
const createPayoutSetupLink = async ({ accountId, returnUrl, refreshUrl }) => {
  const data = await request("POST", `/v1/accounts/${enc(accountId)}/account-links`, {
    idempotencyKey: crypto.randomUUID(),
    body: { type: "payout_destination", return_url: returnUrl, refresh_url: refreshUrl },
  });
  return { url: data.url, expiresAt: data.expires_at ? new Date(data.expires_at) : null };
};

/** Payouts capability and whether the account is active. */
const getAccount = async (accountId) => {
  const data = await request("GET", `/v1/accounts/${enc(accountId)}`);
  const payouts = (data.capabilities && data.capabilities.payouts) || {};
  return { accountId: data.id, isActive: data.is_active !== false, payoutsStatus: payouts.status || null };
};

/**
 * A payout destination with the name the bank holds for it. Only the last
 * four digits of the account number leave this function.
 */
const getPayoutDestination = async ({ accountId, destinationId }) => {
  const d = await request("GET", `/v1/payouts/destinations/${enc(destinationId)}`, { accountId });
  const number = typeof d.account_number === "string" ? d.account_number : "";
  return {
    destinationId: d.id,
    type: d.type,
    currency: d.currency,
    status: d.status,
    isUsable: d.is_usable === true,
    isDefault: d.is_default === true,
    accountName: d.account_name || null,
    bankName: d.bank_name || null,
    bankCode: d.bank_code || null,
    last4: number.length >= 4 ? number.slice(-4) : null,
  };
};

const setDefaultPayoutDestination = async ({ accountId, destinationId }) => {
  await request("PATCH", `/v1/payouts/destinations/${enc(destinationId)}`, {
    accountId,
    idempotencyKey: `rentsafe-default-${destinationId}`,
    body: { is_default: true },
  });
};

/**
 * "daily": NGN paid out every day at 16:00 UTC. "manual": no automatic
 * payouts (used to hold a landlord's payouts).
 */
const setPayoutSchedule = async ({ accountId, mode }) => {
  const schedule =
    mode === "daily" ? { interval: "daily", anchor_hour_utc: PAYOUT_HOUR_UTC } : mode === "manual" ? { interval: "manual" } : null;
  if (!schedule) throw new TypeError(`Unknown payout schedule "${mode}"`);
  await request("POST", "/v1/balance_settings", {
    accountId,
    idempotencyKey: crypto.randomUUID(),
    body: { schedule_by_currency: { NGN: schedule } },
  });
};

// ─── Checkout and charges ────────────────────────────────────────────────────

/**
 * A hosted checkout for one rent payment, as a destination charge: the
 * landlord's account receives the total less platform_fee. The checkout
 * carries RentSafe's payment id in its metadata.
 */
const createCheckout = async ({
  paymentId,
  reference,
  totalKobo,
  platformFeeKobo,
  destinationAccountId,
  paymentMethodTypes,
  customer,
  successUrl,
  cancelUrl,
  idempotencyKey,
}) => {
  const data = await request("POST", "/v1/checkout-sessions", {
    idempotencyKey,
    body: {
      pricing: { currency: "NGN", amount: koboToMajor(totalKobo), price_type: "fixed" },
      transfer_data: { destination: destinationAccountId },
      platform_fee: koboToMajor(platformFeeKobo),
      customer_bears_fee: false,
      payment_method_types: paymentMethodTypes,
      customer: { email: customer.email, name: customer.name },
      success_url: successUrl,
      cancel_url: cancelUrl,
      reference,
      metadata: { paymentId: String(paymentId) },
      expires_in_minutes: 60,
    },
  });
  if (!data.checkout_id || !data.checkout_url) throw new BachsError("Bachs returned no checkout");
  return {
    checkoutId: data.checkout_id,
    checkoutUrl: data.checkout_url,
    expiresAt: data.expires_at ? new Date(data.expires_at) : null,
  };
};

/** A checkout as Bachs has it now: used when a webhook may have been missed. */
const getCheckout = async (checkoutId) => {
  const d = await request("GET", `/v1/checkout-sessions/${enc(checkoutId)}`);
  return {
    checkoutId: d.checkout_id,
    status: d.status || null, // open | completed | expired
    paymentStatus: d.payment_status || null, // paid when a charge was made
    chargeId: (d.charge && (d.charge.payment_id || d.charge.id)) || null,
    paymentId: (d.metadata && d.metadata.paymentId) || null,
    platformFee: majorToKobo(d.platform_fee),
    expiresAt: d.expires_at ? new Date(d.expires_at) : null,
  };
};

const METHOD = { NGN_BANK_TRANSFER: "bank_transfer", NGN_CARD: "card" };

/**
 * A charge, read back from Bachs before RentSafe believes anything a webhook
 * says about it. Amounts in kobo; null where Bachs sent nothing usable.
 */
const getCharge = async (chargeId) => {
  const d = await request("GET", `/v1/payments/${enc(chargeId)}`);
  const currency = d.currency || null;
  const fees = d.fees || null;
  return {
    chargeId: d.payment_id || d.id || chargeId,
    status: typeof d.status === "string" ? d.status.toLowerCase() : null,
    currency,
    amount: majorToKobo(d.amount),
    amountPaid: majorToKobo(d.amount_paid),
    platformFee: majorToKobo(d.platform_fee),
    destinationAmount: majorToKobo(d.destination_amount),
    bachsFee: fees && fees.currency === "NGN" ? majorToKobo(fees.amount) : null,
    checkoutId: d.checkout_id || null,
    reference: d.reference || null,
    paymentId: (d.meta && d.meta.paymentId) || (d.metadata && d.metadata.paymentId) || null,
    method: METHOD[d.payment_method] || (d.payment_method ? "other" : null),
  };
};

// ─── Refunds and recovery ────────────────────────────────────────────────────

/** A full refund of a charge, paid from RentSafe's balance. */
const refund = async ({ chargeId, reference, reason, idempotencyKey }) => {
  const data = await request("POST", "/v1/refunds", {
    idempotencyKey,
    body: { charge_id: chargeId, reference, reason, idempotency_key: idempotencyKey },
  });
  return { refundId: data.refund_id, status: data.status || null };
};

/**
 * Move a landlord's share back from their Bachs balance to RentSafe's. Only
 * works while the money is still in their balance (before it's paid out).
 */
const recoverShare = async ({ accountId, amountKobo, description, idempotencyKey, metadata }) => {
  const data = await request("POST", "/v1/transfers", {
    accountId,
    idempotencyKey,
    body: { destination: "self", amount: koboToMajor(amountKobo), currency: "NGN", description, metadata },
  });
  return { transferId: data.id, status: data.status || null };
};

// ─── Payouts (reconciliation) ────────────────────────────────────────────────

const listPayouts = async ({ accountId, limit = 100, offset = 0 }) => {
  const d = await request("GET", `/v1/payouts?limit=${limit}&offset=${offset}`, { accountId });
  return (d.items || []).map((p) => ({
    payoutId: p.id,
    status: p.status,
    amount: majorToKobo(p.amount),
    totalDebited: majorToKobo(p.total_debited),
    fee: majorToKobo(p.fee),
    currency: p.currency,
    createdAt: p.created_at ? new Date(p.created_at) : null,
    completedAt: p.completed_at ? new Date(p.completed_at) : null,
  }));
};

// ─── Webhooks ────────────────────────────────────────────────────────────────

const constantTimeEqual = (a, b) => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

/**
 * Check X-Bachs-Signature-V2 ("t=<unix seconds>,v1=<hex>[,v1=<hex>]"): an
 * HMAC-SHA256 of "<t>." + the raw body with the webhook secret. Any v1 may
 * match (secret rotation). Refuses a timestamp more than 300 s off.
 * Returns { ok, reason }; never throws, never logs the signature.
 */
const verifyWebhook = (rawBody, headers, nowSeconds = Date.now() / 1000) => {
  const { webhookSecret, webhookToleranceSeconds } = paymentsConfig();
  if (!webhookSecret) return { ok: false, reason: "secret_not_configured" };
  if (!Buffer.isBuffer(rawBody)) return { ok: false, reason: "raw_body_missing" };
  const header = headers["x-bachs-signature-v2"];
  if (!header) return { ok: false, reason: "missing_signature" };

  let timestamp = null;
  const signatures = [];
  for (const part of String(header).split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (key === "t" && /^\d+$/.test(value)) timestamp = Number(value);
    else if (key === "v1" && value) signatures.push(value);
  }
  if (timestamp === null || signatures.length === 0) return { ok: false, reason: "malformed_signature" };
  if (Math.abs(nowSeconds - timestamp) > webhookToleranceSeconds) return { ok: false, reason: "stale_timestamp" };

  const expected = crypto
    .createHmac("sha256", webhookSecret)
    .update(Buffer.concat([Buffer.from(`${timestamp}.`, "utf8"), rawBody]))
    .digest("hex");
  return signatures.some((s) => constantTimeEqual(expected, s)) ? { ok: true } : { ok: false, reason: "bad_signature" };
};

module.exports = {
  BachsError,
  ACCOUNT_RESPONSIBILITIES,
  PAYOUT_HOUR_UTC,
  createLandlordAccount,
  createPayoutSetupLink,
  getAccount,
  getPayoutDestination,
  setDefaultPayoutDestination,
  setPayoutSchedule,
  createCheckout,
  getCheckout,
  getCharge,
  refund,
  recoverShare,
  listPayouts,
  verifyWebhook,
};
