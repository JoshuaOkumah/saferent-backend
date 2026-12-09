require("../helpers/mocks");
const { api } = require("../helpers/request");
const { setupTestDB } = require("../helpers/db");
const { getLandlordWithToken, getTokenForUser } = require("../helpers/auth");
const { createProperty, createUnit } = require("../factories");
const Tenant = require("../../../src/models/Tenant");
const Unit = require("../../../src/models/Unit");
const User = require("../../../src/models/User");
const Lease = require("../../../src/models/Lease");
const RentalAgreement = require("../../../src/models/RentalAgreement");
const TenantInvitation = require("../../../src/models/TenantInvitation");
const AgreementAudit = require("../../../src/models/AgreementAudit");
const generator = require("../../../src/services/agreementGenerator.service");
const transporter = require("../../../src/config/email");

setupTestDB();

describe("Tenant onboarding is atomic", () => {
  let token, landlord, property, unit;

  beforeEach(async () => {
    ({ landlord, token } = await getLandlordWithToken({
      email: "atomic@test.com",
    }));
    property = await createProperty(landlord._id);
    unit = await createUnit(property._id, landlord._id);
  });

  let n = 0;
  const payload = (overrides = {}) => ({
    firstName: "Ada",
    lastName: "Obi",
    email: `ada${Date.now()}${n++}@test.com`,
    phone: "08099887766",
    propertyId: property._id.toString(),
    unitId: unit._id.toString(),
    startDate: "2026-07-01",
    endDate: "2027-06-30",
    rentAmount: 500000,
    paymentFrequency: "Annually",
    ...overrides,
  });

  const counts = async () => ({
    tenants: await Tenant.countDocuments(),
    users: await User.countDocuments({ role: "tenant" }),
    leases: await Lease.countDocuments(),
    agreements: await RentalAgreement.countDocuments(),
    invitations: await TenantInvitation.countDocuments(),
  });
  const NOTHING = {
    tenants: 0,
    users: 0,
    leases: 0,
    agreements: 0,
    invitations: 0,
  };

  test("201 — everything is created and the document is ready", async () => {
    const res = await api.post("/api/tenants/onboard", payload(), token);
    expect(res.status).toBe(201);
    expect(res.body.data.emailSent).toBe(true);
    expect(res.body.data.lease._id).toBeDefined();
    expect(res.body.data.agreement.documentStatus).toBe("ready");
    expect(await counts()).toEqual({
      tenants: 1,
      users: 1,
      leases: 1,
      agreements: 1,
      invitations: 1,
    });

    const tenant = await Tenant.findOne();
    const user = await User.findOne({ role: "tenant" });
    expect(tenant.userAccount.toString()).toBe(user._id.toString());
    expect(user.tenantProfile.toString()).toBe(tenant._id.toString());

    const agreement = await RentalAgreement.findOne();
    expect(agreement.document.secureUrl).toMatch(/^https:/);
    expect(agreement.versions[0].cloudinary.publicId).toBeTruthy();
    const events = (await AgreementAudit.find({ agreement: agreement._id })).map(
      (e) => e.event,
    );
    expect(events).toEqual(
      expect.arrayContaining([
        "AGREEMENT_CREATED",
        "DOCUMENT_GENERATED",
        "DOCUMENT_UPLOADED",
      ]),
    );
    expect((await Unit.findById(unit._id)).status).toBe("Vacant");
  });

  test("a failure inside the transaction leaves nothing behind", async () => {
    const before = (await Unit.findById(unit._id)).toObject();
    jest
      .spyOn(TenantInvitation, "create")
      .mockRejectedValueOnce(new Error("simulated write failure"));

    const res = await api.post("/api/tenants/onboard", payload(), token);
    expect(res.status).toBe(500);
    expect(await counts()).toEqual(NOTHING);
    expect(await AgreementAudit.countDocuments()).toBe(0);

    const after = (await Unit.findById(unit._id)).toObject();
    expect(after.status).toBe(before.status);
    expect(after.tenant ?? null).toEqual(before.tenant ?? null);
    expect(generator.uploadAgreementPDF).not.toHaveBeenCalled();
  });

  test("a PDF render failure creates nothing", async () => {
    generator.renderAgreementPDF.mockRejectedValueOnce(
      new Error("LibreOffice PDF conversion failed"),
    );
    const res = await api.post("/api/tenants/onboard", payload(), token);
    expect(res.status).toBe(500);
    expect(await counts()).toEqual(NOTHING);
  });

  test("an upload failure keeps the onboarding, flags the agreement, and blocks signing until regenerated", async () => {
    generator.uploadAgreementPDF.mockRejectedValueOnce(
      new Error("Cloudinary unavailable"),
    );
    const body = payload();
    const res = await api.post("/api/tenants/onboard", body, token);
    expect(res.status).toBe(201);
    expect(res.body.data.agreement.documentStatus).toBe("needs_regeneration");

    const leaseId = res.body.data.lease._id;
    const agreement = await RentalAgreement.findOne({ lease: leaseId });
    expect(agreement.documentStatus).toBe("needs_regeneration");
    expect(agreement.document.secureUrl).toBeNull();
    expect(
      await AgreementAudit.countDocuments({
        agreement: agreement._id,
        event: "DOCUMENT_UPLOAD_FAILED",
      }),
    ).toBe(1);

    const status = await api.get(`/api/agreements/${leaseId}/status`, token);
    expect(status.body.data.documentAvailable).toBe(false);
    expect(status.body.data.documentStatus).toBe("needs_regeneration");

    // The tenant (once active) can't sign a document that isn't there.
    const tenantUser = await User.findOneAndUpdate(
      { email: body.email },
      { accountStatus: "Active", isVerified: true, password: "Tenant@Test1" },
      { new: true },
    );
    await Tenant.updateOne({ email: body.email }, { status: "Active" });
    const sign = await api.patch(
      `/api/agreements/${leaseId}/tenant-sign`,
      { nonce: "upload-failed" },
      getTokenForUser(tenantUser),
    );
    expect(sign.status).toBe(400);
    expect(sign.body.message).toMatch(/not available/i);

    // The landlord regenerates; the document becomes signable.
    const regen = await api.post(
      `/api/agreements/${leaseId}/regenerate`,
      {},
      token,
    );
    expect(regen.status).toBe(200);
    expect(regen.body.data.documentStatus).toBe("ready");
    expect(regen.body.data.documentAvailable).toBe(true);
    const after = await RentalAgreement.findOne({ lease: leaseId });
    expect(after.documentStatus).toBe("ready");
    expect(after.currentVersion).toBe(2);
  });

  test("regenerate is for the lease's own landlord only", async () => {
    const res = await api.post("/api/tenants/onboard", payload(), token);
    const leaseId = res.body.data.lease._id;
    const { token: otherToken } = await getLandlordWithToken({
      email: "regen-other@test.com",
      phone: "08011119999",
    });
    const { token: adminToken } = await getLandlordWithToken({
      email: "regen-admin@test.com",
      phone: "08011118888",
      role: "admin",
    });
    expect(
      (await api.post(`/api/agreements/${leaseId}/regenerate`, {}, otherToken))
        .status,
    ).toBe(404);
    expect(
      (await api.post(`/api/agreements/${leaseId}/regenerate`, {}, adminToken))
        .status,
    ).toBe(403);
  });

  test("regenerate is refused for a cancelled lease", async () => {
    const res = await api.post("/api/tenants/onboard", payload(), token);
    const leaseId = res.body.data.lease._id;
    await api.patch(`/api/leases/${leaseId}/cancel`, {}, token);
    const regen = await api.post(
      `/api/agreements/${leaseId}/regenerate`,
      {},
      token,
    );
    expect(regen.status).toBe(400);
  });

  test("an email failure still returns 201 with emailSent: false", async () => {
    jest
      .spyOn(transporter, "sendMail")
      .mockRejectedValueOnce(new Error("SMTP down"));
    const res = await api.post("/api/tenants/onboard", payload(), token);
    expect(res.status).toBe(201);
    expect(res.body.data.emailSent).toBe(false);
    expect(res.body.message).toMatch(/could not be sent/i);
    expect(await TenantInvitation.countDocuments({ status: "Pending" })).toBe(
      1,
    );
  });

  test("two concurrent onboardings onto one unit: one 201, one 400, one lease", async () => {
    const results = await Promise.all([
      api.post("/api/tenants/onboard", payload(), token),
      api.post("/api/tenants/onboard", payload(), token),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 400]);
    const refused = results.find((r) => r.status === 400);
    expect(refused.body.message).toMatch(/lease in progress|no longer available/i);
    expect(await Lease.countDocuments({ unit: unit._id })).toBe(1);
    expect(await counts()).toEqual({
      tenants: 1,
      users: 1,
      leases: 1,
      agreements: 1,
      invitations: 1,
    });
  });

  test("concurrent onboardings onto different units all succeed with unique numbers", async () => {
    const units = [unit];
    for (let i = 0; i < 4; i++) {
      units.push(await createUnit(property._id, landlord._id));
    }
    const results = await Promise.all(
      units.map((u) =>
        api.post(
          "/api/tenants/onboard",
          payload({ unitId: u._id.toString() }),
          token,
        ),
      ),
    );
    results.forEach((r) => expect(r.status).toBe(201));
    const leaseNumbers = (await Lease.find()).map((l) => l.leaseNumber);
    const refs = (await RentalAgreement.find()).map(
      (a) => a.agreementReference,
    );
    expect(new Set(leaseNumbers).size).toBe(5);
    expect(new Set(refs).size).toBe(5);
  });
});
