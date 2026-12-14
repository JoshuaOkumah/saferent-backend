const RentalAgreement = require("../models/RentalAgreement");
const AgreementAudit = require("../models/AgreementAudit");
const Lease = require("../models/Lease");
const Tenant = require("../models/Tenant");
const User = require("../models/User");
const Property = require("../models/Property");
const Unit = require("../models/Unit");
const ApiError = require("../utils/ApiError");
const {
  processSignature,
  regenerateAgreement,
  voidAgreement,
  verifyAgreementIntegrity,
} = require("../services/agreement.service");
const { createAuditEvent } = require("../services/auditTrail.service");
const { findLeaseForUser } = require("../services/lease.service");
const { fetchAgreementPdf } = require("../services/agreementDocument.service");
const { sha256 } = require("../utils/crypto");
const {
  sendEmail,
  agreementToSignEmailHTML,
  agreementSignUrl,
} = require("../utils/sendEmail");

// ─── GET /api/agreements/:leaseId ─────────────────────────────────────────────
const getAgreement = async (req, res) => {
  const leaseId = req.params.leaseId;

  // The lease's landlord or tenant, or an admin (read-only).
  const lease = await findLeaseForUser(leaseId, req.user);
  if (!lease) throw new ApiError(404, "Lease not found");

  const agreement = await RentalAgreement.findOne({ lease: leaseId }).populate({
    path: "lease",
    populate: [
      { path: "tenant", select: "firstName lastName email phone" },
      { path: "unit", select: "unitNumber unitType" },
      { path: "property", select: "name address city state" },
      { path: "landlord", select: "name email phone" },
    ],
  });

  if (!agreement) throw new ApiError(404, "Agreement not found");

  // Log view event
  await createAuditEvent({
    agreement: agreement._id,
    agreementReference: agreement.agreementReference,
    event: "DOCUMENT_VIEWED",
    actor: req.user.id,
    actorRole: req.user.role,
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"],
    agreementVersion: agreement.currentVersion,
    documentHash: agreement.document?.documentHash,
  });

  res.status(200).json({ success: true, data: agreement });
};

// ─── GET /api/agreements/:leaseId/document ────────────────────────────────────
// The agreement PDF itself, for the lease's landlord or tenant (or an admin).
// Fetched from Cloudinary with a short-lived signed link and checked against
// the stored hash before it's sent, so the parties read exactly what they sign.
// ?download=1 sends it as an attachment and records DOCUMENT_DOWNLOADED.
const getDocument = async (req, res) => {
  const leaseId = req.params.leaseId;
  const lease = await findLeaseForUser(leaseId, req.user);
  if (!lease) throw new ApiError(404, "Lease not found");

  const agreement = await RentalAgreement.findOne({ lease: leaseId });
  if (!agreement) throw new ApiError(404, "Agreement not found");

  const active = agreement.activeVersion;
  const publicId = active?.cloudinary?.publicId || agreement.document?.publicId;
  const expectedHash = agreement.document?.documentHash;
  if (agreement.documentStatus !== "ready" || !publicId || !expectedHash) {
    throw new ApiError(
      409,
      "The agreement document isn't ready. The landlord needs to regenerate it.",
    );
  }

  let buffer;
  try {
    buffer = await fetchAgreementPdf({
      publicId,
      resourceType: active?.cloudinary?.resourceType || "raw",
    });
  } catch (err) {
    console.error("Agreement download failed:", err.message);
    throw new ApiError(502, "The agreement document couldn't be loaded. Try again in a minute.");
  }

  const audit = {
    agreement: agreement._id,
    agreementReference: agreement.agreementReference,
    actor: req.user.id,
    actorRole: req.user.role,
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"],
    agreementVersion: agreement.currentVersion,
    documentHash: expectedHash,
  };

  const actualHash = sha256(buffer);
  if (actualHash !== expectedHash) {
    await createAuditEvent({
      ...audit,
      event: "DOCUMENT_INTEGRITY_FAILED",
      metadata: { actualHash, source: "document download" },
    });
    throw new ApiError(
      409,
      `Document integrity check failed for ${agreement.agreementReference}. The stored file doesn't match the agreement.`,
    );
  }

  const download = req.query.download === "1" || req.query.download === "true";
  if (download) {
    await createAuditEvent({ ...audit, event: "DOCUMENT_DOWNLOADED" });
  }

  const filename = `${agreement.agreementReference || "agreement"}.pdf`;
  res.set({
    "Content-Type": "application/pdf",
    "Content-Length": buffer.length,
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${filename}"`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.status(200).send(buffer);
};

// ─── GET /api/agreements/:leaseId/status ─────────────────────────────────────
const getSigningStatus = async (req, res) => {
  // The lease's landlord or tenant, or an admin (read-only). Before this check
  // anyone signed in could read any agreement's status.
  const lease = await findLeaseForUser(req.params.leaseId, req.user);
  if (!lease) throw new ApiError(404, "Lease not found");

  const agreement = await RentalAgreement.findOne({
    lease: req.params.leaseId,
  }).select(
    "status isLocked currentVersion tenantSignature landlordSignature document documentStatus agreementReference",
  );

  if (!agreement) throw new ApiError(404, "Agreement not found");

  res.status(200).json({
    success: true,
    data: {
      agreementReference: agreement.agreementReference,
      status: agreement.status,
      isLocked: agreement.isLocked,
      currentVersion: agreement.currentVersion,
      documentAvailable: !!agreement.document?.secureUrl,
      documentStatus: agreement.documentStatus,
      documentUrl: agreement.isLocked
        ? agreement.document?.secureUrl
        : undefined,
      tenantSigned: !!agreement.tenantSignature?.signedAt,
      tenantSignedAt: agreement.tenantSignature?.signedAt || null,
      tenantSignatureId: agreement.tenantSignature?.signatureId || null,
      landlordSigned: !!agreement.landlordSignature?.signedAt,
      landlordSignedAt: agreement.landlordSignature?.signedAt || null,
      landlordSignatureId: agreement.landlordSignature?.signatureId || null,
    },
  });
};

// ─── PATCH /api/agreements/:leaseId/tenant-sign ───────────────────────────────
const tenantSign = async (req, res) => {
  if (req.user.role !== "tenant") {
    throw new ApiError(403, "Only tenants can sign as tenant");
  }

  const { nonce, timezone } = req.body;

  // Resolve tenant's profile and email
  const userAccount = await User.findById(req.user.id);
  if (!userAccount?.tenantProfile)
    throw new ApiError(403, "Tenant profile not found");

  const tenantProfile = await Tenant.findById(userAccount.tenantProfile);
  if (!tenantProfile) throw new ApiError(403, "Tenant profile not found");

  // Verify this lease belongs to this tenant
  const lease = await Lease.findOne({
    _id: req.params.leaseId,
    tenant: tenantProfile._id,
  });
  if (!lease) throw new ApiError(404, "Lease not found");

  // Audit: started signing
  const agreementForAudit = await RentalAgreement.findOne({
    lease: req.params.leaseId,
  });
  if (agreementForAudit) {
    await createAuditEvent({
      agreement: agreementForAudit._id,
      agreementReference: agreementForAudit.agreementReference,
      event: "TENANT_STARTED_SIGNING",
      actor: req.user.id,
      actorRole: "tenant",
      actorEmail: userAccount.email,
      actorName: userAccount.name,
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      agreementVersion: agreementForAudit.currentVersion,
    });
  }

  const result = await processSignature({
    leaseId: req.params.leaseId,
    signerUserId: req.user.id,
    signerRole: "tenant",
    signerEmail: userAccount.email,
    signerName: userAccount.name,
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"] || "",
    timezone: timezone || "Africa/Lagos",
    nonce,
  });

  if (result.duplicate) {
    return res.status(200).json({
      success: true,
      message: "Signature already recorded",
      data: { duplicate: true },
    });
  }

  const message = result.activated
    ? "Agreement signed. Both parties have signed — your lease is now active and your unit is assigned."
    : "Agreement signed successfully. Awaiting landlord signature.";

  res.status(200).json({
    success: true,
    message,
    data: {
      agreementReference: result.agreement.agreementReference,
      status: result.agreement.status,
      signatureId: result.agreement.tenantSignature.signatureId,
      signedAt: result.agreement.tenantSignature.signedAt,
      leaseActivated: result.activated,
    },
  });
};

// ─── PATCH /api/agreements/:leaseId/landlord-sign ────────────────────────────
const landlordSign = async (req, res) => {
  if (!["landlord", "admin"].includes(req.user.role)) {
    throw new ApiError(403, "Only landlords can sign as landlord");
  }

  const { nonce, timezone } = req.body;

  const lease = await Lease.findOne({
    _id: req.params.leaseId,
    landlord: req.user.id,
  });
  if (!lease) throw new ApiError(404, "Lease not found");

  const landlord = await User.findById(req.user.id);

  // Audit: started signing
  const agreementForAudit = await RentalAgreement.findOne({
    lease: req.params.leaseId,
  });
  if (agreementForAudit) {
    await createAuditEvent({
      agreement: agreementForAudit._id,
      agreementReference: agreementForAudit.agreementReference,
      event: "LANDLORD_STARTED_SIGNING",
      actor: req.user.id,
      actorRole: "landlord",
      actorEmail: landlord.email,
      actorName: landlord.name,
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
      agreementVersion: agreementForAudit.currentVersion,
    });
  }

  const result = await processSignature({
    leaseId: req.params.leaseId,
    signerUserId: req.user.id,
    signerRole: "landlord",
    signerEmail: landlord.email,
    signerName: landlord.name,
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"] || "",
    timezone: timezone || "Africa/Lagos",
    nonce,
  });

  if (result.duplicate) {
    return res.status(200).json({
      success: true,
      message: "Signature already recorded",
      data: { duplicate: true },
    });
  }

  const message = result.activated
    ? "Agreement signed. Both parties have signed — the lease is now active and the unit is occupied."
    : "Agreement signed successfully. Awaiting tenant signature.";

  res.status(200).json({
    success: true,
    message,
    data: {
      agreementReference: result.agreement.agreementReference,
      status: result.agreement.status,
      signatureId: result.agreement.landlordSignature.signatureId,
      signedAt: result.agreement.landlordSignature.signedAt,
      leaseActivated: result.activated,
    },
  });
};

// ─── GET /api/agreements/:leaseId/audit ───────────────────────────────────────
const getAuditTrail = async (req, res) => {
  // The lease's landlord, or an admin (read-only).
  const lease = await findLeaseForUser(req.params.leaseId, req.user, {
    allowTenant: false,
  });
  if (!lease) throw new ApiError(404, "Lease not found");

  const agreement = await RentalAgreement.findOne({
    lease: req.params.leaseId,
  });
  if (!agreement) throw new ApiError(404, "Agreement not found");

  const audit = await AgreementAudit.find({ agreement: agreement._id }).sort({
    createdAt: 1,
  });

  res.status(200).json({
    success: true,
    count: audit.length,
    data: audit,
  });
};

// ─── GET /api/agreements/:leaseId/evidence ────────────────────────────────────
// Returns the complete evidence package for a locked agreement
const getEvidencePackage = async (req, res) => {
  // The lease's landlord, or an admin (read-only).
  const lease = await findLeaseForUser(req.params.leaseId, req.user, {
    allowTenant: false,
  });
  if (!lease) throw new ApiError(404, "Lease not found");

  const agreement = await RentalAgreement.findOne({
    lease: req.params.leaseId,
  }).populate({
    path: "lease",
    populate: [
      { path: "tenant", select: "firstName lastName email phone" },
      { path: "unit", select: "unitNumber" },
      { path: "property", select: "name address" },
    ],
  });

  if (!agreement) throw new ApiError(404, "Agreement not found");

  if (!agreement.isLocked) {
    throw new ApiError(
      400,
      "Evidence package is only available after the agreement is fully signed and locked",
    );
  }

  const auditTrail = await AgreementAudit.find({
    agreement: agreement._id,
  }).sort({ createdAt: 1 });

  res.status(200).json({
    success: true,
    data: {
      agreementReference: agreement.agreementReference,
      agreementType: agreement.agreementType,
      status: agreement.status,
      lockedAt: agreement.lockedAt,

      document: {
        url: agreement.document.secureUrl,
        documentHash: agreement.document.documentHash,
        pdfChecksum: agreement.document.pdfChecksum,
        generatedAt: agreement.document.generatedAt,
      },

      tenantSignature: agreement.tenantSignature,
      landlordSignature: agreement.landlordSignature,

      auditTrail,

      parties: {
        lease: agreement.lease,
      },
    },
  });
};

// ─── POST /api/agreements/:leaseId/regenerate ─────────────────────────────────
// Re-renders and re-uploads the agreement, e.g. after a failed upload left it
// flagged "needs_regeneration". The lease's own landlord only; refused once
// the agreement is locked. Any partial signatures are cleared.
const regenerate = async (req, res) => {
  const lease = await findLeaseForUser(req.params.leaseId, req.user, {
    allowAdmin: false,
    allowTenant: false,
  });
  if (!lease) throw new ApiError(404, "Lease not found");
  if (!["Draft", "Pending"].includes(lease.status)) {
    throw new ApiError(
      400,
      "Only an agreement awaiting signatures can be regenerated",
    );
  }

  const agreement = await regenerateAgreement(
    lease._id,
    req.user.id,
    "manual_regeneration",
  );

  res.status(200).json({
    success: true,
    message: "Agreement regenerated",
    data: {
      agreementReference: agreement.agreementReference,
      currentVersion: agreement.currentVersion,
      documentStatus: agreement.documentStatus,
      documentAvailable: !!agreement.document?.secureUrl,
    },
  });
};

// ─── POST /api/agreements/:leaseId/remind ─────────────────────────────────────
// Emails the tenant a link to sign. The lease's own landlord only, while the
// tenant's signature is outstanding, at most once per 24 hours per agreement.
const REMINDER_INTERVAL_MS = 24 * 60 * 60 * 1000;

const formatLagos = (date) =>
  date.toLocaleString("en-GB", {
    timeZone: "Africa/Lagos",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

const remind = async (req, res) => {
  const lease = await findLeaseForUser(req.params.leaseId, req.user, {
    allowAdmin: false,
    allowTenant: false,
  });
  if (!lease) throw new ApiError(404, "Lease not found");
  if (!["Draft", "Pending"].includes(lease.status)) {
    throw new ApiError(400, "Only an agreement awaiting signatures needs a reminder");
  }

  const agreement = await RentalAgreement.findOne({ lease: lease._id });
  if (!agreement) throw new ApiError(404, "Agreement not found");
  if (agreement.status === "Void") {
    throw new ApiError(400, "This agreement is void, so there's nothing to sign");
  }
  if (agreement.tenantSignature?.signedAt) {
    throw new ApiError(400, "The tenant has already signed this agreement");
  }
  if (!agreement.document?.secureUrl) {
    throw new ApiError(
      400,
      "The agreement document isn't available yet. Regenerate it before sending a reminder.",
    );
  }

  const tenant = await Tenant.findById(lease.tenant);
  const account = tenant?.userAccount ? await User.findById(tenant.userAccount) : null;
  if (!tenant || !account || account.accountStatus !== "Active") {
    throw new ApiError(
      400,
      "The tenant hasn't activated their account yet. Resend their invitation instead.",
    );
  }

  // Claim the slot atomically, so two clicks at once send one email.
  const now = new Date();
  const previous = agreement.lastReminderAt;
  const claimed = await RentalAgreement.findOneAndUpdate(
    {
      _id: agreement._id,
      $or: [
        { lastReminderAt: null },
        { lastReminderAt: { $lte: new Date(now.getTime() - REMINDER_INTERVAL_MS) } },
      ],
    },
    { $set: { lastReminderAt: now } },
    { new: true },
  );
  if (!claimed) {
    const latest = await RentalAgreement.findById(agreement._id).select("lastReminderAt");
    const next = new Date(latest.lastReminderAt.getTime() + REMINDER_INTERVAL_MS);
    res.set("Retry-After", String(Math.max(1, Math.ceil((next - now) / 1000))));
    throw new ApiError(
      429,
      `A reminder was already sent in the last 24 hours. You can send another after ${formatLagos(next)}.`,
    );
  }

  const [landlord, property, unit] = await Promise.all([
    User.findById(lease.landlord).select("name"),
    Property.findById(lease.property).select("name"),
    Unit.findById(lease.unit).select("unitNumber"),
  ]);

  try {
    await sendEmail({
      to: account.email,
      subject: `${landlord.name} is waiting for your signature`,
      html: agreementToSignEmailHTML({
        tenantFirstName: tenant.firstName,
        landlordName: landlord.name,
        propertyName: property?.name ?? "",
        unitNumber: unit?.unitNumber ?? "",
        signUrl: agreementSignUrl(lease._id),
        kind: "reminder",
      }),
    });
  } catch (err) {
    // Not sent, so it doesn't count: give the slot back.
    await RentalAgreement.updateOne(
      { _id: agreement._id, lastReminderAt: now },
      { $set: { lastReminderAt: previous ?? null } },
    );
    console.error("[Agreement] Reminder email failed:", err.message);
    throw new ApiError(502, "The reminder couldn't be sent. Try again in a few minutes.");
  }

  await createAuditEvent({
    agreement: agreement._id,
    agreementReference: agreement.agreementReference,
    event: "REMINDER_SENT",
    actor: req.user.id,
    actorRole: "landlord",
    actorEmail: req.user.email ?? null,
    actorName: landlord.name,
    ipAddress: req.ip,
    userAgent: req.headers["user-agent"],
    agreementVersion: agreement.currentVersion,
    metadata: { to: account.email },
  });

  res.status(200).json({
    success: true,
    message: `Reminder sent to ${account.email}`,
    data: {
      sentTo: account.email,
      sentAt: now,
      nextReminderAt: new Date(now.getTime() + REMINDER_INTERVAL_MS),
    },
  });
};

module.exports = {
  remind,
  regenerate,
  getAgreement,
  getDocument,
  getSigningStatus,
  tenantSign,
  landlordSign,
  getAuditTrail,
  getEvidencePackage,
};
