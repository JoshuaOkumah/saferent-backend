const mongoose = require("mongoose");
const crypto = require("crypto");
const RentalAgreement = require("../models/RentalAgreement");
const Lease = require("../models/Lease");
const Unit = require("../models/Unit");
const Tenant = require("../models/Tenant");
const User = require("../models/User");
const Property = require("../models/Property");
const {
  generateAgreementPDF,
  renderAgreementPDF,
  uploadAgreementPDF,
  getAgreementType,
} = require("./agreementGenerator.service");
const { generateLeaseNumber } = require("./lease.service");
const {
  generateAgreementReference,
  generateSignatureId,
  generateSignatureHash,
  sha256,
} = require("../utils/crypto");
const { createAuditEvent } = require("./auditTrail.service");
const { logActivity } = require("./activityLog.service");
const ApiError = require("../utils/ApiError");

/**
 * Parse device info from user agent string.
 * Production-quality: used for audit trail.
 */
const parseUserAgent = (userAgent = "") => {
  const ua = userAgent.toLowerCase();
  let browser = "Unknown";
  let operatingSystem = "Unknown";
  let deviceType = "desktop";

  if (ua.includes("chrome") && !ua.includes("edge")) browser = "Chrome";
  else if (ua.includes("firefox")) browser = "Firefox";
  else if (ua.includes("safari") && !ua.includes("chrome")) browser = "Safari";
  else if (ua.includes("edge")) browser = "Edge";

  if (ua.includes("windows")) operatingSystem = "Windows";
  else if (ua.includes("mac os")) operatingSystem = "macOS";
  else if (ua.includes("linux")) operatingSystem = "Linux";
  else if (ua.includes("android")) operatingSystem = "Android";
  else if (ua.includes("ios") || ua.includes("iphone") || ua.includes("ipad"))
    operatingSystem = "iOS";

  if (ua.includes("mobile") || ua.includes("android")) deviceType = "mobile";
  else if (ua.includes("tablet") || ua.includes("ipad")) deviceType = "tablet";

  return { browser, operatingSystem, deviceType };
};

const BANK_ACCOUNT_REQUIRED =
  "Add your bank account in your profile first. The tenancy agreement names the account your tenant pays rent into.";

/**
 * A landlord can only issue a tenancy agreement once their bank account is
 * saved: the agreement names it as the account rent is paid into, and must
 * never go out with that blank. Takes the landlord document or their id.
 */
const assertLandlordBankAccount = async (landlordOrId, session = null) => {
  const landlord =
    landlordOrId instanceof User
      ? landlordOrId
      : await User.findById(landlordOrId).select("bankAccount").session(session);
  const account = landlord && landlord.bankAccount;
  if (!account || !account.bankName || !account.accountNumber || !account.accountName) {
    throw new ApiError(400, BANK_ACCOUNT_REQUIRED);
  }
  return landlord;
};

/**
 * Create a new agreement for a lease.
 * Called immediately after lease creation.
 */
const createAgreement = async (leaseId, session = null) => {
  const opts = session ? { session } : {};

  const lease = await Lease.findById(leaseId).session(session);
  if (!lease) throw new ApiError(404, "Lease not found");

  const [landlord, tenant, property, unit] = await Promise.all([
    User.findById(lease.landlord).session(session),
    Tenant.findById(lease.tenant).session(session),
    Property.findById(lease.property).session(session),
    Unit.findById(lease.unit).session(session),
  ]);

  await assertLandlordBankAccount(landlord, session);

  const agreementReference = await generateAgreementReference(RentalAgreement);
  const agreementType = getAgreementType(lease.paymentFrequency);

  // Generate the agreement PDF
  const generated = await generateAgreementPDF({
    lease,
    landlord,
    tenant,
    property,
    unit,
    agreementReference,
  });

  const versionEntry = {
    version: 1,
    documentHash: generated.documentHash,
    pdfChecksum: generated.pdfChecksum,
    cloudinary: generated.cloudinary,
    generatedAt: generated.generatedAt,
    isActive: true,
    generationTrigger: "lease_created",
  };

  const [agreement] = await RentalAgreement.create(
    [
      {
        lease: leaseId,
        agreementReference,
        agreementType,
        currentVersion: 1,
        versions: [versionEntry],
        document: {
          publicId: generated.cloudinary.publicId,
          secureUrl: generated.cloudinary.secureUrl,
          documentHash: generated.documentHash,
          pdfChecksum: generated.pdfChecksum,
          generatedAt: generated.generatedAt,
        },
        status: "Pending",
      },
    ],
    opts,
  );

  await createAuditEvent(
    {
      agreement: agreement._id,
      agreementReference,
      event: "AGREEMENT_CREATED",
      actorRole: "system",
      agreementVersion: 1,
      documentHash: generated.documentHash,
      metadata: { leaseId, agreementType },
    },
    session,
  );

  await createAuditEvent(
    {
      agreement: agreement._id,
      agreementReference,
      event: "DOCUMENT_GENERATED",
      actorRole: "system",
      agreementVersion: 1,
      documentHash: generated.documentHash,
      metadata: {
        cloudinaryPublicId: generated.cloudinary.publicId,
        bytes: generated.cloudinary.bytes,
      },
    },
    session,
  );

  return agreement;
};

/**
 * Upload an agreement's rendered PDF after the records that reference it
 * have been committed (tenant onboarding). On success the document becomes
 * signable (documentStatus "ready"). On failure nothing is rolled back: the
 * agreement is flagged "needs_regeneration" so the landlord can regenerate
 * it, and signing stays refused because there is no document URL.
 *
 * Never throws. Returns the updated agreement.
 */
const uploadPendingAgreement = async (agreementId, buffer) => {
  const agreement = await RentalAgreement.findById(agreementId);
  if (!agreement) return null;
  const lease = await Lease.findById(agreement.lease).select("paymentFrequency");

  try {
    const cloudinaryMeta = await uploadAgreementPDF(buffer, {
      agreementReference: agreement.agreementReference,
      paymentFrequency: lease?.paymentFrequency,
    });

    const version = agreement.versions.find(
      (v) => v.version === agreement.currentVersion,
    );
    if (version) version.cloudinary = cloudinaryMeta;
    agreement.document.publicId = cloudinaryMeta.publicId;
    agreement.document.secureUrl = cloudinaryMeta.secureUrl;
    agreement.documentStatus = "ready";
    await agreement.save();

    for (const event of ["DOCUMENT_GENERATED", "DOCUMENT_UPLOADED"]) {
      await createAuditEvent({
        agreement: agreement._id,
        agreementReference: agreement.agreementReference,
        event,
        actorRole: "system",
        agreementVersion: agreement.currentVersion,
        documentHash: agreement.document.documentHash,
        metadata: {
          cloudinaryPublicId: cloudinaryMeta.publicId,
          bytes: cloudinaryMeta.bytes,
        },
      });
    }
  } catch (err) {
    console.error(
      "[Agreement] Upload failed for",
      agreement.agreementReference,
      "-",
      err.message,
    );
    agreement.documentStatus = "needs_regeneration";
    await agreement.save();
    await createAuditEvent({
      agreement: agreement._id,
      agreementReference: agreement.agreementReference,
      event: "DOCUMENT_UPLOAD_FAILED",
      actorRole: "system",
      agreementVersion: agreement.currentVersion,
      documentHash: agreement.document.documentHash,
      metadata: { error: err.message },
    });
  }

  return agreement;
};

/**
 * Create a Pending lease and its agreement atomically, the way onboarding
 * does (POST /api/leases and renewals):
 *   1. Allocate the lease number and agreement reference (atomic counters,
 *      outside the transaction: a failure later leaves a gap, never a duplicate).
 *   2. Render the PDF. A LibreOffice or template failure creates nothing.
 *   3. One transaction: `guard(session)` claims the unit and re-checks what
 *      must still hold, then the lease, the agreement (hashed, no URL yet,
 *      documentStatus "pending_upload") and its audit event are written.
 *   4. Upload the PDF after commit. A failed upload leaves the agreement
 *      "needs_regeneration" rather than undoing the lease.
 *
 * `leaseRecord` holds the lease's fields without number or status.
 * `trigger` is the version's generationTrigger ("lease_created" or "lease_renewed").
 * Returns { leaseId, agreement } (the agreement after the upload attempt).
 */
const createLeaseWithAgreement = async ({
  leaseRecord,
  landlord,
  tenant,
  property,
  unit,
  trigger = "lease_created",
  guard = async () => {},
}) => {
  const leaseNumber = await generateLeaseNumber();
  const agreementReference = await generateAgreementReference(RentalAgreement);

  // Ids fixed up front, so a retried transaction re-creates the same records
  // and the PDF can be rendered before anything is written.
  const leaseId = new mongoose.Types.ObjectId();
  const agreementId = new mongoose.Types.ObjectId();
  const record = { ...leaseRecord, _id: leaseId, leaseNumber, status: "Pending" };

  const rendered = await renderAgreementPDF({
    lease: new Lease(record),
    landlord,
    tenant,
    property,
    unit,
    agreementReference,
  });

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      await guard(session);

      await Lease.create([record], { session });
      await RentalAgreement.create(
        [
          {
            _id: agreementId,
            lease: leaseId,
            agreementReference,
            agreementType: rendered.agreementType,
            currentVersion: 1,
            versions: [
              {
                version: 1,
                documentHash: rendered.documentHash,
                pdfChecksum: rendered.pdfChecksum,
                generatedAt: rendered.generatedAt,
                isActive: true,
                generationTrigger: trigger,
              },
            ],
            document: {
              documentHash: rendered.documentHash,
              pdfChecksum: rendered.pdfChecksum,
              generatedAt: rendered.generatedAt,
            },
            documentStatus: "pending_upload",
            status: "Pending",
          },
        ],
        { session },
      );

      await createAuditEvent(
        {
          agreement: agreementId,
          agreementReference,
          event: "AGREEMENT_CREATED",
          actorRole: "system",
          agreementVersion: 1,
          documentHash: rendered.documentHash,
          metadata: { leaseId, agreementType: rendered.agreementType, trigger },
        },
        session,
      );
    });
  } finally {
    await session.endSession();
  }

  const agreement = await uploadPendingAgreement(agreementId, rendered.buffer);
  return { leaseId, agreement };
};

/**
 * Regenerate agreement when lease details change before signing.
 * Archives the previous version. Blocked after locking.
 */
const regenerateAgreement = async (
  leaseId,
  actorId,
  trigger = "lease_updated",
) => {
  const agreement = await RentalAgreement.findOne({ lease: leaseId });
  if (!agreement) throw new ApiError(404, "Agreement not found");

  if (agreement.isLocked) {
    throw new ApiError(
      400,
      "This agreement is locked and cannot be regenerated",
    );
  }

  const lease = await Lease.findById(leaseId);
  const [landlord, tenant, property, unit] = await Promise.all([
    User.findById(lease.landlord),
    Tenant.findById(lease.tenant),
    Property.findById(lease.property),
    Unit.findById(lease.unit),
  ]);

  await assertLandlordBankAccount(landlord);

  // Archive all current active versions
  agreement.versions.forEach((v) => {
    if (v.isActive) {
      v.isActive = false;
      v.archivedAt = new Date();
    }
  });

  const newVersion = agreement.currentVersion + 1;

  const generated = await generateAgreementPDF({
    lease,
    landlord,
    tenant,
    property,
    unit,
    agreementReference: agreement.agreementReference,
  });

  const versionEntry = {
    version: newVersion,
    documentHash: generated.documentHash,
    pdfChecksum: generated.pdfChecksum,
    cloudinary: generated.cloudinary,
    generatedAt: generated.generatedAt,
    isActive: true,
    generationTrigger: trigger,
  };

  agreement.versions.push(versionEntry);
  agreement.currentVersion = newVersion;
  agreement.document = {
    publicId: generated.cloudinary.publicId,
    secureUrl: generated.cloudinary.secureUrl,
    documentHash: generated.documentHash,
    pdfChecksum: generated.pdfChecksum,
    generatedAt: generated.generatedAt,
  };
  agreement.documentStatus = "ready";

  // Reset any partial signatures — parties must sign the new version
  if (
    agreement.tenantSignature?.signedAt ||
    agreement.landlordSignature?.signedAt
  ) {
    agreement.tenantSignature = {};
    agreement.landlordSignature = {};
    agreement.status = "Pending";
  }

  await agreement.save();

  await createAuditEvent({
    agreement: agreement._id,
    agreementReference: agreement.agreementReference,
    event: "DOCUMENT_REGENERATED",
    actor: actorId,
    actorRole: "system",
    agreementVersion: newVersion,
    documentHash: generated.documentHash,
    metadata: { previousVersion: newVersion - 1, trigger },
  });

  return agreement;
};

/**
 * Core integrity check before any signature is accepted.
 */
const verifyAgreementIntegrity = async (agreementId) => {
  const agreement = await RentalAgreement.findById(agreementId);
  if (!agreement) throw new ApiError(404, "Agreement not found");
  if (agreement.isLocked)
    throw new ApiError(400, "Agreement is already locked");
  if (agreement.status === "Void")
    throw new ApiError(400, "Agreement has been voided");
  if (!agreement.document?.documentHash) {
    throw new ApiError(400, "Agreement document has not been generated yet");
  }
  if (!agreement.document?.secureUrl) {
    throw new ApiError(400, "Agreement document is not available");
  }

  // Confirm active version matches current document hash
  const activeVersion = agreement.versions.find((v) => v.isActive);
  if (!activeVersion)
    throw new ApiError(500, "No active agreement version found");

  if (activeVersion.documentHash !== agreement.document.documentHash) {
    throw new ApiError(
      409,
      "Document integrity check failed. The agreement has been modified. Please contact support.",
    );
  }

  return { agreement, activeVersion };
};

/**
 * Process a signature — called by both landlord and tenant signing controllers.
 * Wrapped in a MongoDB transaction.
 */
const processSignature = async ({
  leaseId,
  signerUserId,
  signerRole,
  signerEmail,
  signerName,
  ipAddress,
  userAgent,
  timezone,
  nonce,
}) => {
  const session = await mongoose.startSession();

  try {
    let result;

    await session.withTransaction(async () => {
      // ── Idempotency check ───────────────────────────────────────────────
      const agreementCheck = await RentalAgreement.findOne({ lease: leaseId })
        .select("+signingNonces")
        .session(session);

      if (!agreementCheck) throw new ApiError(404, "Agreement not found");

      if (nonce && agreementCheck.signingNonces.includes(nonce)) {
        result = { duplicate: true, agreement: agreementCheck };
        return;
      }

      // ── Integrity check — re-fetch WITH signingNonces selected ──────────
      const agreement = await RentalAgreement.findById(agreementCheck._id)
        .select("+signingNonces")
        .session(session);

      if (agreement.isLocked)
        throw new ApiError(400, "Agreement is already locked");
      if (agreement.status === "Void")
        throw new ApiError(400, "Agreement has been voided");
      if (!agreement.document?.documentHash) {
        throw new ApiError(
          400,
          "Agreement document has not been generated yet",
        );
      }
      if (!agreement.document?.secureUrl) {
        throw new ApiError(400, "Agreement document is not available");
      }

      const activeVersion = agreement.versions.find((v) => v.isActive);
      if (!activeVersion)
        throw new ApiError(500, "No active agreement version found");

      if (activeVersion.documentHash !== agreement.document.documentHash) {
        throw new ApiError(
          409,
          "Document integrity check failed. The agreement has been modified. Please contact support.",
        );
      }

      // ── Check not already signed by this party ──────────────────────────
      const existingSig =
        signerRole === "landlord"
          ? agreement.landlordSignature
          : agreement.tenantSignature;

      if (existingSig?.signedAt) {
        throw new ApiError(
          400,
          `This agreement has already been signed by the ${signerRole}`,
        );
      }

      // ── Build signature ──────────────────────────────────────────────────
      const signatureId = generateSignatureId(signerRole);
      const signatureHash = generateSignatureHash(
        signerUserId.toString(),
        agreement.document.documentHash,
        signerRole,
      );
      const { browser, operatingSystem, deviceType } =
        parseUserAgent(userAgent);

      const signature = {
        signatureId,
        signedAt: new Date(),
        ipAddress,
        userAgent,
        browser,
        operatingSystem,
        deviceType,
        signerRole,
        signerId: signerUserId,
        signerEmail,
        signerName,
        agreementVersion: activeVersion.version,
        agreementReference: agreement.agreementReference,
        documentHash: agreement.document.documentHash,
        pdfChecksum: agreement.document.pdfChecksum,
        signatureHash,
        timezone: timezone || "Africa/Lagos",
        locale: "en-NG",
        signingMethod: "password_confirmation",
        verifiedAt: new Date(),
        verificationStatus: "verified",
      };

      if (signerRole === "landlord") {
        agreement.landlordSignature = signature;
      } else {
        agreement.tenantSignature = signature;
      }

      const tenantSigned =
        signerRole === "tenant" ? true : !!agreement.tenantSignature?.signedAt;
      const landlordSigned =
        signerRole === "landlord"
          ? true
          : !!agreement.landlordSignature?.signedAt;

      const bothSigned = tenantSigned && landlordSigned;

      if (bothSigned) {
        agreement.status = "Completed";
        agreement.isLocked = true;
        agreement.lockedAt = new Date();
      } else {
        agreement.status = "Partially Signed";
      }

      // ── Add nonce — signingNonces is now guaranteed to be an array ───────
      if (nonce) {
        if (!Array.isArray(agreement.signingNonces)) {
          agreement.signingNonces = [];
        }
        agreement.signingNonces.push(nonce);
        if (agreement.signingNonces.length > 20) {
          agreement.signingNonces = agreement.signingNonces.slice(-20);
        }
      }

      await agreement.save({ session });

      if (bothSigned) {
        const lease = await Lease.findById(leaseId).session(session);
        lease.status = "Active";
        await lease.save({ session });

        // A renewal: the lease it renews stays Active until now, and is
        // marked Renewed only once both parties have signed the new one.
        let renewed = null;
        if (lease.renewedFrom) {
          renewed = await Lease.findById(lease.renewedFrom).session(session);
          if (renewed && ["Active", "Expired"].includes(renewed.status)) {
            renewed.status = "Renewed";
            renewed.renewedTo = lease._id;
            await renewed.save({ session });
          }
        }

        // Same occupant for a renewal; a new tenant otherwise.
        const unit = await Unit.findById(lease.unit).session(session);
        unit.status = "Occupied";
        unit.tenant = lease.tenant;
        await unit.save({ session });

        const tenant = await Tenant.findById(lease.tenant).session(session);
        tenant.status = "Active";
        await tenant.save({ session });

        await createAuditEvent(
          {
            agreement: agreement._id,
            agreementReference: agreement.agreementReference,
            event: "AGREEMENT_LOCKED",
            actor: signerUserId,
            actorRole: signerRole,
            actorEmail: signerEmail,
            actorName: signerName,
            ipAddress,
            userAgent,
            agreementVersion: activeVersion.version,
            documentHash: agreement.document.documentHash,
            metadata: { signatureId, triggeredActivation: true },
          },
          session,
        );

        await createAuditEvent(
          {
            agreement: agreement._id,
            agreementReference: agreement.agreementReference,
            event: "LEASE_ACTIVATED",
            actorRole: "system",
            agreementVersion: activeVersion.version,
            metadata: {
              leaseId: lease._id.toString(),
              ...(renewed && { renewedFrom: renewed._id.toString() }),
            },
          },
          session,
        );

        await logActivity({
          actor: signerUserId,
          action: renewed ? "LEASE_RENEWED" : "LEASE_CREATED",
          entity: "Lease",
          entityId: lease._id,
          meta: {
            trigger: "Both parties signed agreement",
            agreementReference: agreement.agreementReference,
            ...(renewed && {
              oldLeaseNumber: renewed.leaseNumber,
              newLeaseNumber: lease.leaseNumber,
            }),
          },
        });
      }

      const auditEvent =
        signerRole === "landlord" ? "LANDLORD_SIGNED" : "TENANT_SIGNED";

      await createAuditEvent(
        {
          agreement: agreement._id,
          agreementReference: agreement.agreementReference,
          event: auditEvent,
          actor: signerUserId,
          actorRole: signerRole,
          actorEmail: signerEmail,
          actorName: signerName,
          ipAddress,
          userAgent,
          agreementVersion: activeVersion.version,
          documentHash: agreement.document.documentHash,
          metadata: { signatureId, signatureHash },
        },
        session,
      );

      result = { duplicate: false, agreement, activated: bothSigned };
    });

    return result;
  } finally {
    await session.endSession();
  }
};

/**
 * Void an agreement — called when lease is cancelled or invitation expires.
 */
const voidAgreement = async (leaseId, actorId = null, session = null) => {
  const agreement = await RentalAgreement.findOne({ lease: leaseId }).session(
    session,
  );
  if (!agreement || agreement.isLocked) return;

  agreement.status = "Void";
  await agreement.save({ session });

  await createAuditEvent(
    {
      agreement: agreement._id,
      agreementReference: agreement.agreementReference,
      event: "AGREEMENT_VOIDED",
      actor: actorId,
      actorRole: actorId ? "landlord" : "system",
      metadata: { leaseId },
    },
    session,
  );
};

module.exports = {
  assertLandlordBankAccount,
  createAgreement,
  createLeaseWithAgreement,
  uploadPendingAgreement,
  regenerateAgreement,
  verifyAgreementIntegrity,
  processSignature,
  voidAgreement,
};
