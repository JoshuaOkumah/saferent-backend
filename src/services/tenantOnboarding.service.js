// const crypto = require("crypto");
// const User = require("../models/User");
// const Tenant = require("../models/Tenant");
// const Lease = require("../models/Lease");
// const Unit = require("../models/Unit");
// const Property = require("../models/Property");
// const TenantInvitation = require("../models/TenantInvitation");
// const ApiError = require("../utils/ApiError");
// const { generateSecureToken } = require("../utils/token");
// const {
//   generateLeaseNumber,
//   getActiveLeaseForUnit,
//   hasOverlappingLease,
// } = require("./lease.service");
// const { sendEmail, tenantInvitationEmailHTML } = require("../utils/sendEmail");
// const { logActivity } = require("./activityLog.service");

// /**
//  * The full atomic onboarding flow:
//  * 1. Validate property + unit ownership and availability
//  * 2. Check email is not already a RentSafe User account
//  * 3. Create Tenant record
//  * 4. Create User account (password = null, status = Pending Activation)
//  * 5. Create Lease
//  * 6. Update unit (Occupied)
//  * 7. Generate activation token + TenantInvitation record
//  * 8. Send invitation email
//  */
// const onboardTenant = async ({
//   landlordId,
//   landlordName,
//   tenantData,
//   leaseData,
// }) => {
//   const {
//     firstName,
//     lastName,
//     email,
//     phone,
//     alternatePhone,
//     gender,
//     dateOfBirth,
//     nationality,
//     occupation,
//     employer,
//     workAddress,
//     emergencyContact,
//     guarantor,
//     governmentIdType,
//     governmentIdNumber,
//     notes,
//     propertyId,
//     unitId,
//   } = tenantData;

//   const {
//     startDate,
//     endDate,
//     rentAmount,
//     securityDeposit,
//     serviceCharge,
//     paymentFrequency,
//     rentDueDay,
//     gracePeriod,
//     noticePeriod,
//     renewalOption,
//     leaseNotes,
//   } = leaseData;

//   // ── 1. Verify property belongs to this landlord ───────────────────────────
//   const property = await Property.findOne({
//     _id: propertyId,
//     owner: landlordId,
//   });
//   if (!property) throw new ApiError(404, "Property not found");
//   if (property.status === "Archived")
//     throw new ApiError(400, "Cannot onboard a tenant to an archived property");

//   // ── 2. Verify unit belongs to this property ───────────────────────────────
//   const unit = await Unit.findOne({
//     _id: unitId,
//     property: propertyId,
//     owner: landlordId,
//   });
//   if (!unit) throw new ApiError(404, "Unit not found in this property");
//   if (unit.isArchived)
//     throw new ApiError(400, "Cannot onboard a tenant to an archived unit");
//   if (unit.status === "Occupied")
//     throw new ApiError(400, "This unit is already occupied");
//   if (unit.status === "Under Maintenance")
//     throw new ApiError(400, "This unit is under maintenance");

//   // ── 3. No active lease on this unit ──────────────────────────────────────
//   const existingActiveLease = await getActiveLeaseForUnit(unitId);
//   if (existingActiveLease)
//     throw new ApiError(400, "An active lease already exists for this unit");

//   // ── 4. Check for overlapping dates ────────────────────────────────────────
//   const overlap = await hasOverlappingLease(
//     unitId,
//     new Date(startDate),
//     new Date(endDate),
//   );
//   if (overlap)
//     throw new ApiError(
//       400,
//       "Lease dates overlap with an existing lease for this unit",
//     );

//   // ── 5. Email must not already be a RentSafe User account ─────────────────
//   const existingUser = await User.findOne({ email });
//   if (existingUser) {
//     throw new ApiError(
//       409,
//       "This email is already associated with a RentSafe account. The tenant can log in with their existing account.",
//     );
//   }

//   // ── 6. Email must not already be used by another tenant of this landlord ──
//   const existingTenant = await Tenant.findOne({ owner: landlordId, email });
//   if (existingTenant) {
//     throw new ApiError(
//       409,
//       "A tenant with this email already exists in your account",
//     );
//   }

//   // ── 7. Create Tenant record ───────────────────────────────────────────────
//   const tenant = await Tenant.create({
//     owner: landlordId,
//     firstName,
//     lastName,
//     email,
//     phone,
//     alternatePhone: alternatePhone || null,
//     gender: gender || null,
//     dateOfBirth: dateOfBirth || null,
//     nationality: nationality || "Nigerian",
//     occupation: occupation || null,
//     employer: employer || null,
//     workAddress: workAddress || null,
//     emergencyContact: emergencyContact || null,
//     guarantor: guarantor || null,
//     governmentIdType: governmentIdType || null,
//     governmentIdNumber: governmentIdNumber || null,
//     notes: notes || null,
//     status: "Pending Activation",
//   });

//   // ── 8. Create User account (no password, pending activation) ─────────────
//   const userAccount = await User.create({
//     name: `${firstName} ${lastName}`,
//     email,
//     phone,
//     password: null,
//     role: "tenant",
//     provider: "local",
//     isVerified: false,
//     accountStatus: "Pending Activation",
//     createdBy: landlordId,
//     tenantProfile: tenant._id,
//   });

//   // Link User account back to Tenant
//   tenant.userAccount = userAccount._id;
//   await tenant.save();

//   // ── 9. Create Lease ───────────────────────────────────────────────────────
//   const leaseNumber = await generateLeaseNumber();
//   const lease = await Lease.create({
//     leaseNumber,
//     tenant: tenant._id,
//     property: propertyId,
//     unit: unitId,
//     landlord: landlordId,
//     startDate: new Date(startDate),
//     endDate: new Date(endDate),
//     rentAmount,
//     securityDeposit: securityDeposit || 0,
//     serviceCharge: serviceCharge || 0,
//     paymentFrequency: paymentFrequency || "Monthly",
//     rentDueDay: rentDueDay || 1,
//     gracePeriod: gracePeriod ?? 7,
//     noticePeriod: noticePeriod ?? 30,
//     renewalOption: renewalOption ?? true,
//     notes: leaseNotes || null,
//     status: "Active",
//   });

//   // ── 10. Update unit ───────────────────────────────────────────────────────
//   unit.status = "Occupied";
//   unit.tenant = tenant._id;
//   await unit.save();

//   // ── 11. Generate activation token ─────────────────────────────────────────
//   const { plain: activationToken, hash: tokenHash } =
//     await generateSecureToken();
//   const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

//   // Cancel any previous pending invitations for this tenant (safety)
//   await TenantInvitation.updateMany(
//     { tenant: tenant._id, status: "Pending" },
//     { status: "Cancelled" },
//   );

//   const invitation = await TenantInvitation.create({
//     tenant: tenant._id,
//     userAccount: userAccount._id,
//     invitedBy: landlordId,
//     email,
//     tokenHash,
//     expiresAt,
//     status: "Pending",
//     propertyName: property.name,
//     unitNumber: unit.unitNumber,
//     landlordName,
//   });

//   // ── 12. Send invitation email ──────────────────────────────────────────────
//   const activationUrl = `${process.env.CLIENT_URL}/activate?token=${activationToken}&email=${encodeURIComponent(email)}`;

//   await sendEmail({
//     to: email,
//     subject: `You've been invited to RentSafe by ${landlordName}`,
//     html: tenantInvitationEmailHTML({
//       landlordName,
//       propertyName: property.name,
//       unitNumber: unit.unitNumber,
//       activationUrl,
//       tenantFirstName: firstName,
//     }),
//   });

//   await logActivity({
//     actor: landlordId,
//     action: "TENANT_CREATED",
//     entity: "Tenant",
//     entityId: tenant._id,
//     meta: {
//       name: `${firstName} ${lastName}`,
//       email,
//       leaseNumber,
//       unitNumber: unit.unitNumber,
//       propertyName: property.name,
//     },
//   });

//   return { tenant, lease, invitation };
// };

// module.exports = { onboardTenant };

const User = require("../models/User");
const Tenant = require("../models/Tenant");
const Lease = require("../models/Lease");
const Unit = require("../models/Unit");
const Property = require("../models/Property");
const TenantInvitation = require("../models/TenantInvitation");
const RentalAgreement = require("../models/RentalAgreement");
const ApiError = require("../utils/ApiError");
const mongoose = require("mongoose");
const {
  assertLandlordPayoutAccount,
  uploadPendingAgreement,
} = require("./agreement.service");
const { renderAgreementPDF } = require("./agreementGenerator.service");
const { createAuditEvent } = require("./auditTrail.service");
const { generateAgreementReference } = require("../utils/crypto");
const { generateSecureToken } = require("../utils/token");
const {
  generateLeaseNumber,
  getActiveLeaseForUnit,
  hasOverlappingLease,
} = require("./lease.service");
const { sendEmail, tenantInvitationEmailHTML } = require("../utils/sendEmail");
const { logActivity } = require("./activityLog.service");

const onboardTenant = async ({
  landlordId,
  landlordName,
  tenantData,
  leaseData,
}) => {
  const {
    firstName,
    lastName,
    email,
    phone,
    alternatePhone,
    gender,
    dateOfBirth,
    nationality,
    occupation,
    employer,
    workAddress,
    emergencyContact,
    guarantor,
    governmentIdType,
    governmentIdNumber,
    notes,
    propertyId,
    unitId,
  } = tenantData;

  const {
    startDate,
    endDate,
    rentAmount,
    securityDeposit,
    serviceCharge,
    paymentFrequency,
    rentDueDay,
    gracePeriod,
    noticePeriod,
    renewalOption,
    leaseNotes,
    agreementType,
    minorRepairsLimit,
  } = leaseData;

  // ── 0. Rent needs the landlord's verified payout account ──────────────────
  // Checked first, so nothing is created for an agreement that can't be issued.
  const landlord = await User.findById(landlordId);
  await assertLandlordPayoutAccount(landlord);

  // ── 1. Verify property ────────────────────────────────────────────────────
  const property = await Property.findOne({
    _id: propertyId,
    owner: landlordId,
  });
  if (!property) throw new ApiError(404, "Property not found");
  if (property.status === "Archived") {
    throw new ApiError(400, "Cannot onboard a tenant to an archived property");
  }

  // ── 2. Verify unit ────────────────────────────────────────────────────────
  const unit = await Unit.findOne({
    _id: unitId,
    property: propertyId,
    owner: landlordId,
  });
  if (!unit) throw new ApiError(404, "Unit not found in this property");
  if (unit.isArchived)
    throw new ApiError(400, "Cannot onboard a tenant to an archived unit");

  // Unit must be fully vacant — not just unoccupied
  // A PENDING lease means the unit is being processed, block a second onboarding
  if (unit.status === "Occupied") {
    throw new ApiError(400, "This unit is already occupied");
  }
  if (unit.status === "Under Maintenance") {
    throw new ApiError(400, "This unit is under maintenance");
  }

  // ── 3. Block if a pending or active lease already exists on the unit ──────
  const existingLease = await getActiveLeaseForUnit(unitId);
  if (existingLease) {
    throw new ApiError(
      400,
      "This unit already has a lease in progress. Complete or cancel it before onboarding a new tenant.",
    );
  }

  // ── 4. Check overlapping dates ────────────────────────────────────────────
  const overlap = await hasOverlappingLease(
    unitId,
    new Date(startDate),
    new Date(endDate),
  );
  if (overlap) {
    throw new ApiError(
      400,
      "Lease dates overlap with an existing lease for this unit",
    );
  }

  // ── 5. Email checks ───────────────────────────────────────────────────────
  const existingUser = await User.findOne({ email });
  if (existingUser) {
    throw new ApiError(
      409,
      "This email is already associated with a RentSafe account",
    );
  }

  const existingTenant = await Tenant.findOne({ owner: landlordId, email });
  if (existingTenant) {
    throw new ApiError(
      409,
      "A tenant with this email already exists in your account",
    );
  }

  // ── 6. Allocate numbers ───────────────────────────────────────────────────
  // Atomic counters, outside the transaction: a failure later leaves a gap
  // in the numbering, never a duplicate.
  const leaseNumber = await generateLeaseNumber();
  const agreementReference = await generateAgreementReference(RentalAgreement);

  // ── 7. Build every record in memory, with ids assigned up front ───────────
  // Ids are fixed here so a retried transaction re-creates the same records,
  // and so the PDF can be rendered before anything is written.
  const tenantId = new mongoose.Types.ObjectId();
  const userAccountId = new mongoose.Types.ObjectId();
  const leaseId = new mongoose.Types.ObjectId();
  const agreementId = new mongoose.Types.ObjectId();
  const invitationId = new mongoose.Types.ObjectId();

  const tenantRecord = {
    _id: tenantId,
    owner: landlordId,
    userAccount: userAccountId,
    firstName,
    lastName,
    email,
    phone,
    alternatePhone: alternatePhone || null,
    gender: gender || null,
    dateOfBirth: dateOfBirth || null,
    nationality: nationality || "Nigerian",
    occupation: occupation || null,
    employer: employer || null,
    workAddress: workAddress || null,
    emergencyContact: emergencyContact || null,
    guarantor: guarantor || null,
    governmentIdType: governmentIdType || null,
    governmentIdNumber: governmentIdNumber || null,
    notes: notes || null,
    status: "Pending Activation",
  };

  const userRecord = {
    _id: userAccountId,
    name: `${firstName} ${lastName}`,
    email,
    phone,
    password: null,
    role: "tenant",
    provider: "local",
    isVerified: false,
    accountStatus: "Pending Activation",
    createdBy: landlordId,
    tenantProfile: tenantId,
  };

  // Lease is PENDING; the unit stays VACANT until both parties sign.
  const leaseRecord = {
    _id: leaseId,
    leaseNumber,
    tenant: tenantId,
    property: propertyId,
    unit: unitId,
    landlord: landlordId,
    startDate: new Date(startDate),
    endDate: new Date(endDate),
    rentAmount,
    securityDeposit: securityDeposit || 0,
    serviceCharge: serviceCharge || 0,
    paymentFrequency: paymentFrequency || "Monthly",
    rentDueDay: rentDueDay || 1,
    gracePeriod: gracePeriod ?? 7,
    noticePeriod: noticePeriod ?? 30,
    renewalOption: renewalOption ?? true,
    minorRepairsLimit,
    notes: leaseNotes || null,
    status: "Pending",
  };

  // ── 8. Render the agreement PDF before writing anything ───────────────────
  // A LibreOffice or template failure here leaves nothing behind.
  const rendered = await renderAgreementPDF({
    lease: new Lease(leaseRecord),
    landlord,
    tenant: new Tenant(tenantRecord),
    property,
    unit,
    agreementReference,
  });

  const { plain: activationToken, hash: tokenHash } =
    await generateSecureToken();
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

  // ── 9. Write everything in one transaction ────────────────────────────────
  const session = await mongoose.startSession();
  let tenant, lease, agreement, invitation;
  try {
    await session.withTransaction(async () => {
      // Claim the unit inside the transaction. Two onboardings onto the same
      // unit both write this document, so one of them hits a write conflict
      // and retries, and its re-check below then sees the other's lease.
      const claimed = await Unit.updateOne(
        {
          _id: unitId,
          isArchived: { $ne: true },
          status: { $nin: ["Occupied", "Under Maintenance"] },
        },
        { $currentDate: { updatedAt: true } },
        { session },
      );
      if (claimed.matchedCount === 0) {
        throw new ApiError(400, "This unit is no longer available");
      }
      const inProgress = await Lease.findOne({
        unit: unitId,
        status: { $in: ["Active", "Pending"] },
      }).session(session);
      if (inProgress) {
        throw new ApiError(
          400,
          "This unit already has a lease in progress. Complete or cancel it before onboarding a new tenant.",
        );
      }

      [tenant] = await Tenant.create([tenantRecord], { session });
      await User.create([userRecord], { session });
      [lease] = await Lease.create([leaseRecord], { session });

      // The document is hashed but not uploaded yet: no URL, so it can't be
      // signed until the upload after commit succeeds.
      [agreement] = await RentalAgreement.create(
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
                generationTrigger: "lease_created",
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

      [invitation] = await TenantInvitation.create(
        [
          {
            _id: invitationId,
            tenant: tenantId,
            userAccount: userAccountId,
            invitedBy: landlordId,
            email,
            tokenHash,
            expiresAt,
            status: "Pending",
            propertyName: property.name,
            unitNumber: unit.unitNumber,
            landlordName,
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
          metadata: { leaseId, agreementType: rendered.agreementType },
        },
        session,
      );
    });
  } finally {
    await session.endSession();
  }

  // ── 10. Upload the PDF, after commit ──────────────────────────────────────
  // A failed upload flags the agreement for regeneration rather than undoing
  // the onboarding.
  agreement = await uploadPendingAgreement(agreementId, rendered.buffer);

  // ── 11. Send the invitation email ─────────────────────────────────────────
  // The records are committed, so a mail failure is reported, not thrown;
  // the landlord can use "Resend invite".
  const activationUrl = `${process.env.CLIENT_URL}/activate?token=${activationToken}&email=${encodeURIComponent(email)}`;
  let emailSent = true;
  try {
    await sendEmail({
      to: email,
      subject: `You've been invited to RentSafe by ${landlordName}`,
      html: tenantInvitationEmailHTML({
        landlordName,
        propertyName: property.name,
        unitNumber: unit.unitNumber,
        activationUrl,
        tenantFirstName: firstName,
      }),
    });
  } catch (err) {
    emailSent = false;
    console.error("[Onboarding] Invitation email failed:", err.message);
  }

  await logActivity({
    actor: landlordId,
    action: "TENANT_CREATED",
    entity: "Tenant",
    entityId: tenantId,
    meta: {
      name: `${firstName} ${lastName}`,
      email,
      leaseNumber,
      unitNumber: unit.unitNumber,
      propertyName: property.name,
      emailSent,
      documentStatus: agreement?.documentStatus,
      note: "Lease is PENDING — unit remains VACANT until agreement is fully signed",
    },
  });

  return { tenant, lease, agreement, invitation, emailSent };
};

module.exports = { onboardTenant };
