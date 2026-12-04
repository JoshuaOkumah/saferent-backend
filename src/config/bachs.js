/**
 * Bachs.io provider configuration.
 * Centralizes every environment-dependent value the Bachs service needs.
 *
 * Documented values (https://docs.bachs.io/api-reference/api-standards):
 *  - Production base URL: https://api.bachs.io        (sk_live_ keys)
 *  - Sandbox base URL:    https://sandbox-api.bachs.io (sk_sandbox_ keys)
 *  - Webhook signature tolerance: 300 seconds (replay window)
 */
const WEBHOOK_TOLERANCE_SECONDS = 300;

// Request timeout for a single Bachs API call.
const REQUEST_TIMEOUT_MS = 15000;

// Retry transient failures (network / timeout / 429 / 5xx).
const MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 500;

module.exports = {
  secretKey: process.env.BACHS_SECRET_KEY,
  // Build against sandbox first — override with BACHS_BASE_URL for production.
  baseUrl: process.env.BACHS_BASE_URL || "https://sandbox-api.bachs.io",
  webhookSecret: process.env.BACHS_WEBHOOK_SECRET,
  clientUrl: process.env.CLIENT_URL || "http://localhost:5173",
  webhookToleranceSeconds: WEBHOOK_TOLERANCE_SECONDS,
  requestTimeoutMs: REQUEST_TIMEOUT_MS,
  maxRetries: MAX_RETRIES,
  retryBaseDelayMs: RETRY_BASE_DELAY_MS,
};
