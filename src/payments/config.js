// Payments configuration. Secrets come only from the environment, and the app
// refuses to start with a combination that could move real money by mistake.

const BASE_URLS = {
  sandbox: "https://sandbox-api.bachs.io",
  live: "https://api.bachs.io",
};

const KEY_PREFIX = { sandbox: "sk_sandbox_", live: "sk_live_" };

/**
 * Read and check the payments settings.
 * Throws (so the server never starts) when:
 *  - BACHS_ENV is not "sandbox" or "live";
 *  - BACHS_ENV is "live" and NODE_ENV isn't "production";
 *  - BACHS_SECRET_KEY is set but belongs to the other environment.
 * A missing key is allowed (payments are then unavailable, every call to
 * Bachs fails with 503), so the rest of the app can run without them.
 */
const loadPaymentsConfig = (env = process.env) => {
  const bachsEnv = String(env.BACHS_ENV || "sandbox")
    .trim()
    .toLowerCase();
  if (!BASE_URLS[bachsEnv]) {
    throw new Error('BACHS_ENV must be "sandbox" or "live"');
  }
  if (bachsEnv === "live" && env.NODE_ENV !== "production") {
    throw new Error("Refusing to start: BACHS_ENV=live is only allowed when NODE_ENV=production");
  }

  const secretKey = env.BACHS_SECRET_KEY || "";
  if (secretKey && !secretKey.startsWith(KEY_PREFIX[bachsEnv])) {
    // Never echo the key itself.
    throw new Error(`Refusing to start: BACHS_SECRET_KEY is not a ${bachsEnv} key`);
  }

  const clientUrl = (env.CLIENT_URL || "http://localhost:5173").replace(/\/+$/, "");
  return Object.freeze({
    env: bachsEnv,
    baseUrl: BASE_URLS[bachsEnv],
    secretKey,
    webhookSecret: env.BACHS_WEBHOOK_SECRET || "",
    cardsEnabled:
      String(env.PAYMENTS_CARDS_ENABLED || "false")
        .trim()
        .toLowerCase() === "true",
    // Bachs refuses localhost return URLs; set PAYMENTS_RETURN_URL to a public
    // address (e.g. a tunnel to the frontend) when testing against the sandbox.
    returnUrl: (env.PAYMENTS_RETURN_URL || clientUrl).replace(/\/+$/, ""),
    clientUrl,
    webhookToleranceSeconds: 300,
    requestTimeoutMs: 15000,
  });
};

let current = null;
/** The process-wide config, loaded once. */
const paymentsConfig = () => {
  if (!current) current = loadPaymentsConfig();
  return current;
};

/** Tests only: re-read the environment on the next paymentsConfig(). */
const resetPaymentsConfig = () => {
  current = null;
};

module.exports = { loadPaymentsConfig, paymentsConfig, resetPaymentsConfig, BASE_URLS };
