const Payment = require("../models/Payment");
const Lease = require("../models/Lease");
const ApiError = require("../utils/ApiError");
const { findLeaseForUser } = require("../services/lease.service");
const {
  createPayment,
  initializeCheckout,
} = require("../services/paymentService");

// ─── POST /api/payments ────────────────────────────────────────────────────────
// Tenant creates a pending payment for a given lease + month/year
const createPaymentHandler = async (req, res) => {
  const { lease, month, year } = req.body;

  const payment = await createPayment({
    leaseId: lease,
    tenantUserId: req.user.id,
    month,
    year,
  });

  res.status(201).json({
    success: true,
    payment: {
      id: payment._id,
      status: payment.status,
      amount: payment.amount,
      month: payment.month,
      year: payment.year,
      dueDate: payment.dueDate,
      transactionReference: payment.transactionReference,
    },
  });
};

// ─── POST /api/payments/:id/checkout ──────────────────────────────────────────
const initializeCheckoutHandler = async (req, res) => {
  const payment = await initializeCheckout({
    paymentId: req.params.id,
    tenantUserId: req.user.id,
  });

  res.status(200).json({
    success: true,
    payment: {
      id: payment._id,
      status: payment.status,
      checkoutUrl: payment.checkoutUrl,
      transactionReference: payment.transactionReference,
    },
  });
};

// ─── GET /api/payments/my ──────────────────────────────────────────────────────
// Tenant's own payment history
const getMyPayments = async (req, res) => {
  const User = require("../models/User");
  const userAccount = await User.findById(req.user.id);
  if (!userAccount?.tenantProfile)
    throw new ApiError(403, "Tenant profile not found");

  const { status, month, year, page = 1, limit = 10 } = req.query;
  const filter = { tenant: userAccount.tenantProfile };

  if (status) filter.status = status;
  if (month) filter.month = Number(month);
  if (year) filter.year = Number(year);

  const skip = (Number(page) - 1) * Number(limit);

  const [payments, total] = await Promise.all([
    Payment.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(Number(limit)),
    Payment.countDocuments(filter),
  ]);

  res.status(200).json({
    success: true,
    data: payments,
    pagination: {
      total,
      page: Number(page),
      limit: Number(limit),
      totalPages: Math.ceil(total / Number(limit)),
    },
  });
};

// ─── GET /api/leases/:id/payments ─────────────────────────────────────────────
// Landlord views payment history for a specific lease
const getLeasePayments = async (req, res) => {
  // The lease's landlord, or an admin (read-only).
  const lease = await findLeaseForUser(req.params.id, req.user, {
    allowTenant: false,
  });
  if (!lease) throw new ApiError(404, "Lease not found");

  const payments = await Payment.find({ lease: lease._id }).sort({
    year: -1,
    month: -1,
  });

  res.status(200).json({
    success: true,
    count: payments.length,
    data: payments,
  });
};

// ─── GET /api/payments ─────────────────────────────────────────────────────────
// Landlord/Admin — all payments across their properties, filterable
const getPayments = async (req, res) => {
  const {
    status,
    month,
    year,
    tenant,
    lease,
    dateFrom,
    dateTo,
    page = 1,
    limit = 10,
  } = req.query;

  const filter = req.user.role === "admin" ? {} : { landlord: req.user.id };

  if (status) filter.status = status;
  if (month) filter.month = Number(month);
  if (year) filter.year = Number(year);
  if (tenant) filter.tenant = tenant;
  if (lease) filter.lease = lease;
  if (dateFrom || dateTo) {
    filter.createdAt = {};
    if (dateFrom) filter.createdAt.$gte = new Date(dateFrom);
    if (dateTo) filter.createdAt.$lte = new Date(dateTo);
  }

  const skip = (Number(page) - 1) * Number(limit);

  const [payments, total] = await Promise.all([
    Payment.find(filter)
      .populate("tenant", "firstName lastName email")
      .populate("unit", "unitNumber")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(Number(limit)),
    Payment.countDocuments(filter),
  ]);

  res.status(200).json({
    success: true,
    data: payments,
    pagination: {
      total,
      page: Number(page),
      limit: Number(limit),
      totalPages: Math.ceil(total / Number(limit)),
    },
  });
};

// ─── GET /api/payments/:id ─────────────────────────────────────────────────────
const getPaymentById = async (req, res) => {
  const filter = { _id: req.params.id };
  if (req.user.role !== "admin") filter.landlord = req.user.id;

  const payment = await Payment.findOne(filter)
    .populate("tenant", "firstName lastName email")
    .populate("unit", "unitNumber")
    .populate("lease", "leaseNumber");

  if (!payment) throw new ApiError(404, "Payment not found");

  res.status(200).json({ success: true, data: payment });
};

module.exports = {
  createPaymentHandler,
  initializeCheckoutHandler,
  getMyPayments,
  getLeasePayments,
  getPayments,
  getPaymentById,
};
