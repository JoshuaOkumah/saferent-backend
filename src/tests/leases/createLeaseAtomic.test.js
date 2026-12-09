require("../helpers/mocks");
const { api } = require("../helpers/request");
const { setupTestDB } = require("../helpers/db");
const { getLandlordWithToken } = require("../helpers/auth");
const { createProperty, createUnit, createTenant } = require("../factories");
const Lease = require("../../../src/models/Lease");
const Unit = require("../../../src/models/Unit");
const RentalAgreement = require("../../../src/models/RentalAgreement");
const AgreementAudit = require("../../../src/models/AgreementAudit");
const generator = require("../../../src/services/agreementGenerator.service");

// POST /api/leases writes the lease and its agreement in one transaction, the
// way onboarding does, and uploads the PDF after commit.

setupTestDB();

describe("POST /api/leases is atomic", () => {
  let landlord, token, property, unit, otherUnit, tenant, otherTenant;

  beforeEach(async () => {
    ({ landlord, token } = await getLandlordWithToken({ email: "atomicland@test.com" }));
    property = await createProperty(landlord._id);
    unit = await createUnit(property._id, landlord._id, { unitNumber: "Flat 1A" });
    otherUnit = await createUnit(property._id, landlord._id, { unitNumber: "Flat 1B" });
    tenant = await createTenant(landlord._id, { email: "atomic1@test.com" });
    otherTenant = await createTenant(landlord._id, { email: "atomic2@test.com" });
  });

  const payload = (over = {}) => ({
    tenantId: tenant._id.toString(),
    propertyId: property._id.toString(),
    unitId: unit._id.toString(),
    startDate: "2027-01-01",
    endDate: "2027-12-31",
    rentAmount: 850000,
    paymentFrequency: "Annually",
    ...over,
  });
  const counts = async () => ({
    leases: await Lease.countDocuments(),
    agreements: await RentalAgreement.countDocuments(),
    audits: await AgreementAudit.countDocuments(),
  });

  test("201 — the lease, its agreement and audit events, with the document ready", async () => {
    const res = await api.post("/api/leases", payload(), token);
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe("Pending");
    expect(res.body.agreement.documentStatus).toBe("ready");
    expect(res.body.agreement.agreementReference).toMatch(/^RS-AGR-\d{4}-\d{6}$/);

    const agreement = await RentalAgreement.findOne({ lease: res.body.data._id });
    expect(agreement.versions[0].generationTrigger).toBe("lease_created");
    expect(agreement.document.secureUrl).toBeTruthy();
    const events = (await AgreementAudit.find({ agreement: agreement._id })).map((e) => e.event);
    expect(events).toEqual(expect.arrayContaining(["AGREEMENT_CREATED", "DOCUMENT_GENERATED", "DOCUMENT_UPLOADED"]));
    // The unit is untouched until both sign.
    expect((await Unit.findById(unit._id)).status).toBe("Vacant");
  });

  test("a PDF render failure creates nothing", async () => {
    generator.renderAgreementPDF.mockRejectedValueOnce(new Error("LibreOffice PDF conversion failed"));
    const res = await api.post("/api/leases", payload(), token);
    expect(res.status).toBe(500);
    expect(await counts()).toEqual({ leases: 0, agreements: 0, audits: 0 });
  });

  test("an upload failure keeps the lease and flags the agreement for regeneration", async () => {
    generator.uploadAgreementPDF.mockRejectedValueOnce(new Error("Cloudinary unavailable"));
    const res = await api.post("/api/leases", payload(), token);
    expect(res.status).toBe(201);
    expect(res.body.agreement.documentStatus).toBe("needs_regeneration");
    const agreement = await RentalAgreement.findOne({ lease: res.body.data._id });
    expect(agreement.document.secureUrl).toBeNull();
    expect(await AgreementAudit.countDocuments({ agreement: agreement._id, event: "DOCUMENT_UPLOAD_FAILED" })).toBe(1);
  });

  test("two leases onto one unit at once: one is created, the other refused", async () => {
    const results = await Promise.all([
      api.post("/api/leases", payload(), token),
      api.post("/api/leases", payload({ tenantId: otherTenant._id.toString() }), token),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
    expect(await Lease.countDocuments({ unit: unit._id })).toBe(1);
    expect(await RentalAgreement.countDocuments()).toBe(1);
  });

  test("two leases for one tenant at once: one is created, the other refused", async () => {
    const results = await Promise.all([
      api.post("/api/leases", payload(), token),
      api.post("/api/leases", payload({ unitId: otherUnit._id.toString() }), token),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
    expect(await Lease.countDocuments({ tenant: tenant._id })).toBe(1);
    expect(await RentalAgreement.countDocuments()).toBe(1);
  });
});
