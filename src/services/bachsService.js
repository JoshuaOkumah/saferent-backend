const crypto = require("crypto");
const bachsConfig = require("../config/bachs");
const ApiError = require("../utils/ApiError");

/**
 * Isolates all Bachs.io-specific logic behind this single service.
 * Nothing else in the app is allowed to call Bachs directly.
 *
 * Every value in this file is verified against the official documentation
 * at https://docs.bachs.io (fetched 2026-10-02):
 *
 *  - Auth:        `Authorization: Bearer sk_...`            (API Standards)
 *  - Base URLs:   https://sandbox-api.bachs.io / https://api.bachs.io
 *  - Checkout:    POST /v1/checkout-sessions with exactly one of
 *                 `product_cart` or `pricing`               (Create checkout session)
 *  - Money:       decimal string in MAJOR units ("75000.00"), never a number,
 *                 never minor units                         (API Standards)
 *  - Reference:   your own id, unique per account, max 128 chars
 *  - Idempotency: `Idempotency-Key` header on POST /v1/*, cached 24h,
 *                 2xx responses only                         (Idempotency)
 *  - Charge read: GET /v1/payments/charges/{charge_id}       (Get Charge Status)
 *  - Webhooks:    HMAC-SHA256 hex of `"{timestamp}.{raw_body}"`
 *                 headers `X-Bachs-Timestamp` + `X-Bachs-Signature`
 *                 and/or `X-Bachs-Signature-V2: t=...,v1=...`
 *                 tolerance 300s                             (Setting Up Webhooks)
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ─── Money helpers ────────────────────────────────────────────────────────────

/**
 * Convert a RentSafe amount into Bachs' wire format: a decimal string in
 * major units with exactly two decimals ("75000.00").
 * Rejects anything that is not a finite, non-negative number with at most
 * two decimal places, so a value can never silently round into a different
 * charge.
 */
const toBachsAmount = (value) => {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) {
    throw new ApiError(400, "Invalid payment amount");
  }
  const rounded = Math.round(n * 100) / 100;
  if (Math.abs(n - rounded) > 1e-9) {
    throw new ApiError(400, "Payment amount must have at most 2 decimal places");
  }
  return rounded.toFixed(2);
};

/**
 * Non-throwing normalizer used when comparing provider amounts to ours.
 * Returns null when the value cannot be represented as money.
 */
const normalizeAmount = (value) => {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return null;
  return (Math.round(n * 100) / 100).toFixed(2);
};

/** Compare two money values (number or decimal string) at 2-decimal precision. */
const amountsEqual = (a, b) => {
  const na = normalizeAmount(a);
  const nb = normalizeAmount(b);
  return na !== null && nb !== null && na === nb;
};

// ─── HTTP layer ───────────────────────────────────────────────────────────────

/**
 * Marks an error as safe to retry (network failure, timeout, 429, 5xx).
 */
const markTransient = (err) => {
  err.isTransient = true;
  return err;
};

/**
 * Low-level HTTP call to the Bachs API.
 * Retries only transient failures, and always with the same Idempotency-Key
 * so a request whose response was lost cannot create a duplicate resource.
 */
const bachsRequest = async (path, { method = "GET", body, idempotencyKey } = {}) => {
  const url = `${bachsConfig.baseUrl}${path}`;

  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    Authorization: `Bearer ${bachsConfig.secretKey}`,
  };
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(bachsConfig.requestTimeoutMs),
    });
  } catch (networkErr) {
    // Timeout, DNS, connection reset — outcome unknown, safe to retry with
    // the same Idempotency-Key.
    const err = new Error(`Bachs network error: ${networkErr.message}`);
    throw markTransient(err);
  }

  const data = await response.json().catch(() => ({}));

  if (response.status === 429) {
    const err = new Error("Bachs rate limit exceeded");
    throw markTransient(err);
  }

  if (response.status >= 500) {
    const err = new Error(`Bachs server error: ${response.status}`);
    err.providerResponse = data;
    throw markTransient(err);
  }

  if (!response.ok) {
    // Provider-side rejections are surfaced as 502 so callers never mistake
    // them for a client-side payment error (401/403 = our credential problem).
    const err = new ApiError(
      502,
      data.detail || data.message || "Bachs request failed",
    );
    err.providerStatus = response.status;
    err.providerErrorCode = data.error_code;
    err.providerResponse = data;
    throw err;
  }

  return data;
};

/**
 * Wraps a Bachs call with retry logic for transient failures only.
 * 4xx responses are never retried — they are deterministic.
 */
const withRetry = async (fn, attempt = 1) => {
  try {
    return await fn();
  } catch (err) {
    const isRetryable = err.isTransient === true;
    if (isRetryable && attempt < bachsConfig.maxRetries) {
      await sleep(bachsConfig.retryBaseDelayMs * attempt);
      return withRetry(fn, attempt + 1);
    }
    throw err;
  }
};

// ─── Checkout sessions ────────────────────────────────────────────────────────

/**
 * Create a hosted checkout session for a raw (product-less) amount.
 * Returns { checkoutId, checkoutUrl, expiresAt, status, raw }.
 *
 * Pricing is sent as `pricing` (decimal string, major units) — RentSafe prices
 * each rent payment dynamically and has no catalog product.
 */
const createCheckoutSession = async ({
  amount,
  currency,
  reference,
  customerEmail,
  customerName,
  metadata,
  successUrl,
  cancelUrl,
  expiresInMinutes,
  idempotencyKey,
}) => {
  return withRetry(async () => {
    const data = await bachsRequest("/v1/checkout-sessions", {
      method: "POST",
      idempotencyKey,
      body: {
        pricing: {
          currency,
          amount: toBachsAmount(amount),
          price_type: "fixed",
        },
        customer: {
          email: customerEmail,
          name: customerName,
        },
        success_url: successUrl,
        cancel_url: cancelUrl,
        reference,
        metadata,
        expires_in_minutes: expiresInMinutes,
      },
    });

    return {
      checkoutId: data.checkout_id,
      checkoutUrl: data.checkout_url,
      expiresAt: data.expires_at ? new Date(data.expires_at) : null,
      status: data.status,
      raw: data,
    };
  });
};

/** Read a checkout session back from Bachs. */
const getCheckoutSession = async (checkoutId) => {
  return withRetry(() =>
    bachsRequest(`/v1/checkout-sessions/${encodeURIComponent(checkoutId)}`, {
      method: "GET",
    }),
  );
};

/**
 * Read a charge (payin) back from Bachs.
 * Used to verify a webhook before marking a RentSafe payment as paid.
 */
const getCharge = async (chargeId) => {
  return withRetry(() =>
    bachsRequest(`/v1/payments/charges/${encodeURIComponent(chargeId)}`, {
      method: "GET",
    }),
  );
};

// ─── Webhook signature verification ──────────────────────────────────────────

const timingSafeEqualStrings = (a, b) => {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

const computeSignature = (timestamp, rawBody) => {
  // Signed message is `"{timestamp}.{raw_body}"` — the raw bytes, unparsed.
  const prefix = Buffer.from(`${timestamp}.`, "utf8");
  return crypto
    .createHmac("sha256", bachsConfig.webhookSecret)
    .update(Buffer.concat([prefix, rawBody]))
    .digest("hex");
};

/**
 * Verify a Bachs webhook delivery against the documented scheme.
 *
 * Prefers `X-Bachs-Signature-V2` (`t={ts},v1={sig}[,v1=...]`) because it
 * carries the timestamp inline and supports multiple signatures during a
 * secret rotation. Falls back to `X-Bachs-Signature` (hex over
 * `"{X-Bachs-Timestamp}.{raw_body}"`) when V2 is absent.
 *
 * Also enforces the documented 300-second tolerance as replay protection.
 *
 * Returns { ok: boolean, reason?: string }.
 */
const verifyWebhookSignature = (rawBody, headers, nowSeconds = Date.now() / 1000) => {
  if (!bachsConfig.webhookSecret) {
    return { ok: false, reason: "webhook_secret_not_configured" };
  }

  if (!rawBody || !Buffer.isBuffer(rawBody)) {
    return { ok: false, reason: "raw_body_missing" };
  }

  const v2Header = headers["x-bachs-signature-v2"];
  const v1Header = headers["x-bachs-signature"];
  const timestampHeader = headers["x-bachs-timestamp"];

  let timestamp;
  const expectedSignatures = [];

  if (v2Header) {
    let rawTimestamp = null;
    for (const part of String(v2Header).split(",")) {
      const idx = part.indexOf("=");
      if (idx === -1) continue;
      const key = part.slice(0, idx).trim();
      const value = part.slice(idx + 1).trim();
      if (key === "t") rawTimestamp = value;
      else if (key === "v1") expectedSignatures.push(value);
    }
    timestamp = parseInt(rawTimestamp, 10);
  } else if (v1Header && timestampHeader) {
    timestamp = parseInt(timestampHeader, 10);
    expectedSignatures.push(String(v1Header).trim());
  } else {
    return { ok: false, reason: "missing_signature_headers" };
  }

  if (!Number.isFinite(timestamp) || expectedSignatures.length === 0) {
    return { ok: false, reason: "malformed_signature_headers" };
  }

  // Replay protection — reject deliveries outside the documented window.
  if (Math.abs(nowSeconds - timestamp) > bachsConfig.webhookToleranceSeconds) {
    return { ok: false, reason: "stale_timestamp" };
  }

  const expected = computeSignature(timestamp, rawBody);
  const matched = expectedSignatures.some((sig) =>
    timingSafeEqualStrings(expected, sig),
  );

  return matched ? { ok: true } : { ok: false, reason: "signature_mismatch" };
};

// ─── Status mapping ───────────────────────────────────────────────────────────

/**
 * Map a Bachs charge status to RentSafe's internal payment status.
 *
 * Source: "Charge Statuses" (https://docs.bachs.io/guides/payments/get-charge-status)
 * Webhook events carry the same values in UPPERCASE, so input is lowercased.
 *
 * Returns null for statuses we do not recognise (caller must ignore them).
 * `processing` means "still in flight" — not a transition on its own.
 */
const mapChargeStatus = (chargeStatus) => {
  if (typeof chargeStatus !== "string" || !chargeStatus) return null;
  const status = chargeStatus.toLowerCase();

  switch (status) {
    case "created":
    case "processing":
    case "underpaid":
      return "processing";
    case "succeeded":
    case "accepted":
    case "overpaid":
      return "paid";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "expired":
      return "expired";
    case "refunded":
    case "partially_refunded":
    case "auto_refunded":
      return "refunded";
    default:
      return null;
  }
};

module.exports = {
  createCheckoutSession,
  getCheckoutSession,
  getCharge,
  verifyWebhookSignature,
  mapChargeStatus,
  toBachsAmount,
  normalizeAmount,
  amountsEqual,
};
