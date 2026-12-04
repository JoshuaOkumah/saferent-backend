const { body, query } = require("express-validator");

const createPaymentRules = [
  body("lease")
    .notEmpty()
    .withMessage("Lease ID is required")
    .isMongoId()
    .withMessage("Invalid lease ID"),
  body("month")
    .notEmpty()
    .withMessage("Month is required")
    .isInt({ min: 1, max: 12 })
    .withMessage("Month must be between 1 and 12"),
  body("year")
    .notEmpty()
    .withMessage("Year is required")
    .isInt({ min: 2020, max: 2100 })
    .withMessage("Invalid year"),
];

const listPaymentRules = [
  query("status")
    .optional()
    .isIn([
      "pending",
      "processing",
      "paid",
      "failed",
      "cancelled",
      "expired",
      "refunded",
    ])
    .withMessage("Invalid status filter"),
  query("month")
    .optional()
    .isInt({ min: 1, max: 12 })
    .withMessage("Month must be between 1 and 12"),
  query("year")
    .optional()
    .isInt({ min: 2020, max: 2100 })
    .withMessage("Invalid year"),
  query("page").optional().isInt({ min: 1 }),
  query("limit").optional().isInt({ min: 1, max: 100 }),
];

module.exports = { createPaymentRules, listPaymentRules };
