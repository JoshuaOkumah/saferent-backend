// Payment routes. Three routers, mounted in app.js:
//   /api/payments        tenants, landlords (and admins read-only)
//   /api/admin/payments  admins only
//   /api/webhooks/bachs  Bachs; raw body, signature-checked

const express = require("express");
const rateLimit = require("express-rate-limit");
const protect = require("../middleware/protect");
const restrictTo = require("../middleware/restrictTo");
const c = require("./payment.controller");
const { handleBachsWebhook } = require("./webhook.controller");

/** Per signed-in user, not per IP. */
const perUser = (max, windowMs, message) =>
  rateLimit({
    windowMs,
    max,
    keyGenerator: (req) => `user:${req.user.id}`,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message },
    // Tests drive many checkouts quickly; PAYMENTS_RATE_LIMIT_TEST=1 turns it on.
    skip: () => process.env.NODE_ENV === "test" && process.env.PAYMENTS_RATE_LIMIT_TEST !== "1",
  });

const checkoutLimiter = perUser(10, 15 * 60 * 1000, "Too many payment attempts. Try again in a few minutes.");
const bankChangeLimiter = perUser(5, 60 * 60 * 1000, "Too many attempts to change your payout account. Try again later.");

// ─── /api/payments ────────────────────────────────────────────────────────────
const paymentsRouter = express.Router();
paymentsRouter.use(protect);

paymentsRouter.get("/payout-account", restrictTo("landlord"), c.getPayoutAccount);
paymentsRouter.post("/payout-account/setup", restrictTo("landlord"), c.setupPayoutAccount);
paymentsRouter.post("/payout-account/confirm", restrictTo("landlord"), c.confirmPayoutAccount);
paymentsRouter.post("/payout-account/change/request", restrictTo("landlord"), bankChangeLimiter, c.requestBankChange);
paymentsRouter.post("/payout-account/change/confirm", restrictTo("landlord"), bankChangeLimiter, c.confirmBankChange);

paymentsRouter.post("/checkout", restrictTo("tenant"), checkoutLimiter, c.createCheckout);
paymentsRouter.get("/", restrictTo("tenant", "landlord", "admin"), c.listPayments);
paymentsRouter.get("/debts", restrictTo("landlord"), c.getDebts);
paymentsRouter.get("/:id/receipt", restrictTo("tenant", "landlord", "admin"), c.getReceipt);
paymentsRouter.get("/:id", restrictTo("tenant", "landlord", "admin"), c.getPayment);

// ─── /api/admin/payments ──────────────────────────────────────────────────────
const adminRouter = express.Router();
adminRouter.use(protect, restrictTo("admin"));
adminRouter.post("/:id/refund", c.refundPayment);

// ─── /api/webhooks/bachs ──────────────────────────────────────────────────────
const webhookRouter = express.Router();
webhookRouter.post("/bachs", express.raw({ type: "*/*", limit: "1mb" }), handleBachsWebhook);

module.exports = { paymentsRouter, adminRouter, webhookRouter, getLeasePayments: c.getLeasePayments };
