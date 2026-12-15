// HTTP handlers for payments, payout accounts and admin refunds. Thin: the
// services do the work and decide every status.

const mongoose = require("mongoose");
const Payment = require("../models/Payment");
const ApiError = require("../utils/ApiError");
const { findLeaseForUser } = require("../services/lease.service");
const payments = require("./payment.service");
const payouts = require("./payout.service");
const { requestContext } = require("./audit");
const { buildReceiptPdf } = require("./receipt");

// ─── Tenant: checkout ─────────────────────────────────────────────────────────

const createCheckout = async (req, res) => {
  // Only the lease and the period are read: any amount sent is ignored.
  const { leaseId, period } = req.body || {};
  const { payment, reused } = await payments.createCheckout(req.user, { leaseId, period }, requestContext(req));
  res.status(reused ? 200 : 201).json({ success: true, reused, data: payments.viewOf(payment, "tenant") });
};

// ─── Reading payments ────────────────────────────────────────────────────────

const listPayments = async (req, res) => {
  const { items, total, page, limit } = await payments.listPayments(req.user, req.query);
  res.status(200).json({
    success: true,
    data: items,
    pagination: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) },
  });
};

const getPayment = async (req, res) => {
  const payment = await payments.findPaymentForUser(req.params.id, req.user);
  if (!payment) throw new ApiError(404, "Payment not found");
  if (req.user.role !== "tenant") await payments.withNames(payment);
  res.status(200).json({ success: true, data: payments.viewOf(payment, req.user.role) });
};

const RECEIPTABLE = ["paid", "paid_out", "refunded", "disputed", "dispute_lost"];

const getReceipt = async (req, res) => {
  const found = await payments.findPaymentForUser(req.params.id, req.user);
  if (!found) throw new ApiError(404, "Payment not found");
  if (!RECEIPTABLE.includes(found.status)) throw new ApiError(409, "There's no receipt until the payment is made");

  const payment = await Payment.findById(found._id)
    .populate("tenant", "firstName lastName")
    .populate("landlord", "name")
    .populate("unit", "unitNumber")
    .populate({ path: "lease", select: "leaseNumber property", populate: { path: "property", select: "name address city" } });
  const property = payment.lease && payment.lease.property;
  const pdf = buildReceiptPdf({
    payment,
    tenantName: payment.tenant ? `${payment.tenant.firstName} ${payment.tenant.lastName}` : null,
    landlordName: payment.landlord ? payment.landlord.name : null,
    place: [payment.unit && payment.unit.unitNumber, property && property.name, property && property.city].filter(Boolean).join(", "),
    leaseNumber: payment.lease ? payment.lease.leaseNumber : null,
  });
  res.set({
    "Content-Type": "application/pdf",
    "Content-Disposition": `inline; filename="${payment.reference}-receipt.pdf"`,
    "Cache-Control": "private, no-store",
  });
  res.status(200).send(pdf);
};

/** GET /api/leases/:id/payments: the lease's landlord or an admin. */
const getLeasePayments = async (req, res) => {
  const lease = await findLeaseForUser(req.params.id, req.user, { allowTenant: false });
  if (!lease) throw new ApiError(404, "Lease not found");
  const items = await Payment.find({ lease: lease._id, periodKey: { $exists: true } }).sort({ period: -1 });
  await payments.withNames(items);
  res.status(200).json({ success: true, count: items.length, data: items.map((p) => payments.viewOf(p, req.user.role)) });
};

// ─── Landlord: what they owe RentSafe ────────────────────────────────────────

/** GET /api/payments/debts: refunds and lost disputes still being recovered, and the settled ones. */
const getDebts = async (req, res) => {
  res.status(200).json({ success: true, data: await payments.debtSummary(req.user.id) });
};

// ─── Landlord: payout account ────────────────────────────────────────────────

const getPayoutAccount = async (req, res) => {
  res.status(200).json({ success: true, data: await payouts.getPayoutAccount(req.user.id) });
};

const setupPayoutAccount = async (req, res) => {
  const result = await payouts.setupPayoutAccount(req.user.id, requestContext(req));
  res.status(200).json({ success: true, data: result });
};

const confirmPayoutAccount = async (req, res) => {
  if (!req.body || req.body.confirm !== true) throw new ApiError(400, "Confirm that this is your bank account");
  res.status(200).json({ success: true, data: await payouts.confirmPayoutAccount(req.user.id, requestContext(req)) });
};

const requestBankChange = async (req, res) => {
  const result = await payouts.requestBankChange(req.user.id, req.body && req.body.password, requestContext(req));
  res.status(200).json({ success: true, data: result });
};

const confirmBankChange = async (req, res) => {
  const result = await payouts.confirmBankChange(req.user.id, req.body && req.body.code, requestContext(req));
  res.status(200).json({ success: true, data: result });
};

// ─── Admin ───────────────────────────────────────────────────────────────────

const refundPayment = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(404, "Payment not found");
  const payment = await payments.refundPayment(req.params.id, req.body && req.body.reason, requestContext(req));
  res.status(202).json({ success: true, data: payments.viewOf(payment, "admin") });
};

module.exports = {
  getDebts,
  createCheckout,
  listPayments,
  getPayment,
  getReceipt,
  getLeasePayments,
  getPayoutAccount,
  setupPayoutAccount,
  confirmPayoutAccount,
  requestBankChange,
  confirmBankChange,
  refundPayment,
};
