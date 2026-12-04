const express = require("express");
const router = express.Router();

const {
  createPaymentHandler,
  initializeCheckoutHandler,
  getMyPayments,
  getPayments,
  getPaymentById,
} = require("../controllers/payment.controller");

const protect = require("../middleware/protect");
const restrictTo = require("../middleware/restrictTo");
const validate = require("../middleware/validate");
const {
  createPaymentRules,
  listPaymentRules,
} = require("../validators/payment.validator");

router.use(protect);

// Tenant routes
router.post(
  "/",
  restrictTo("tenant"),
  createPaymentRules,
  validate,
  createPaymentHandler,
);
router.post("/:id/checkout", restrictTo("tenant"), initializeCheckoutHandler);
router.get("/my", restrictTo("tenant"), getMyPayments);

// Landlord/Admin routes
router.get(
  "/",
  restrictTo("landlord", "admin"),
  listPaymentRules,
  validate,
  getPayments,
);
router.get("/:id", restrictTo("landlord", "admin"), getPaymentById);

module.exports = router;
