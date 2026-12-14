const express = require("express");
const router = express.Router();

const {
  getAgreement,
  getSigningStatus,
  getDocument,
  tenantSign,
  landlordSign,
  getAuditTrail,
  getEvidencePackage,
  regenerate,
  remind,
} = require("../controllers/agreement.controller");

const protect = require("../middleware/protect");
const restrictTo = require("../middleware/restrictTo");

router.use(protect);

// Both landlord and tenant can view agreement and signing status
router.get("/:leaseId", getAgreement);
router.get("/:leaseId/status", getSigningStatus);
router.get("/:leaseId/document", getDocument);

// Landlord only
router.patch(
  "/:leaseId/landlord-sign",
  restrictTo("landlord", "admin"),
  landlordSign,
);
router.post("/:leaseId/regenerate", restrictTo("landlord"), regenerate);
router.post("/:leaseId/remind", restrictTo("landlord"), remind);
router.get("/:leaseId/audit", restrictTo("landlord", "admin"), getAuditTrail);
router.get(
  "/:leaseId/evidence",
  restrictTo("landlord", "admin"),
  getEvidencePackage,
);

// Tenant only
router.patch("/:leaseId/tenant-sign", restrictTo("tenant"), tenantSign);

module.exports = router;
