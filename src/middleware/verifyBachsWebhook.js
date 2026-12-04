const bachsService = require("../services/bachsService");
const ApiError = require("../utils/ApiError");

/**
 * Verifies the Bachs webhook signature BEFORE any business logic runs.
 *
 * Matches the documented scheme (https://docs.bachs.io/guides/webhooks/overview):
 *  - `X-Bachs-Signature-V2: t={timestamp},v1={hmac}` (preferred) or
 *    `X-Bachs-Signature: {hmac}` + `X-Bachs-Timestamp: {timestamp}`
 *  - HMAC-SHA256 over `"{timestamp}.{raw_body}"`, hex encoded
 *  - 300-second tolerance as replay protection
 *
 * Requires the raw request body — this route is mounted with express.raw()
 * in app.js, before express.json() can parse (and alter) the bytes.
 */
const verifyBachsWebhook = (req, res, next) => {
  const result = bachsService.verifyWebhookSignature(req.body, req.headers);

  if (!result.ok) {
    console.warn(`[Webhook] Rejected delivery: ${result.reason}`);
    throw new ApiError(401, "Invalid webhook signature");
  }

  // Signature verified — parse the raw buffer into JSON now.
  try {
    req.bachsEvent = JSON.parse(req.body.toString("utf8"));
  } catch (err) {
    throw new ApiError(400, "Invalid webhook payload — could not parse JSON");
  }

  next();
};

module.exports = verifyBachsWebhook;
