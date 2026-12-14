require("../helpers/mocks");
const { api } = require("../helpers/request");
const { setupTestDB } = require("../helpers/db");
const { getLandlordWithToken, getTenantWithToken } = require("../helpers/auth");
const { createProperty, createUnit, createTenant, createActiveLease } = require("../factories");
const Lease = require("../../../src/models/Lease");
const Unit = require("../../../src/models/Unit");
const User = require("../../../src/models/User");
const RentalAgreement = require("../../../src/models/RentalAgreement");
const AgreementAudit = require("../../../src/models/AgreementAudit");
const transporter = require("../../../src/config/email");
const generator = require("../../../src/services/agreementGenerator.service");

// Renewals get their own agreement, signed by both parties like a first lease.
// The renewal starts Pending; the lease it renews stays Active until both sign.

setupTestDB();

describe("Lease renewal agreements", () => {
  let landlord, token, property, unit, tenant, tenantToken, lease;

  beforeEach(async () => {
    ({ landlord, token } = await getLandlordWithToken({ email: "renewland@test.com" }));
    property = await createProperty(landlord._id);
    unit = await createUnit(property._id, landlord._id);
    tenant = await createTenant(landlord._id, { email: "renewtenant@test.com", firstName: "Adaeze" });
    ({ token: tenantToken } = await getTenantWithToken(tenant._id, { email: "renewtenant@test.com" }));
    lease = await createActiveLease(tenant._id, property._id, unit._id, landlord._id);
  });

  const renew = (body = {}) =>
    api.post(
      `/api/leases/${lease._id}/renew`,
      { startDate: "2027-07-01", endDate: "2028-06-30", rentAmount: 550000, ...body },
      token,
    );
  const sign = (leaseId, role) =>
    api.patch(
      `/api/agreements/${leaseId}/${role}-sign`,
      { nonce: `${role}-${leaseId}`, timezone: "Africa/Lagos" },
      role === "tenant" ? tenantToken : token,
    );

  test("201 — the renewal is Pending with its own agreement, and the current lease stays Active", async () => {
    const res = await renew();
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe("Pending");
    expect(res.body.data.rentAmount).toBe(550000);
    expect(res.body.data.leaseNumber).not.toBe(lease.leaseNumber);
    expect(res.body.agreement.documentStatus).toBe("ready");

    const renewal = await Lease.findById(res.body.data._id);
    expect(renewal.renewedFrom.toString()).toBe(lease._id.toString());

    const agreement = await RentalAgreement.findOne({ lease: renewal._id });
    expect(agreement.status).toBe("Pending");
    expect(agreement.documentStatus).toBe("ready");
    expect(agreement.document.secureUrl).toBeTruthy();
    expect(agreement.versions[0].generationTrigger).toBe("lease_renewed");
    expect(agreement.agreementReference).toMatch(/^RS-AGR-\d{4}-\d{6}$/);
    // Rendered from the lease's own terms (the template follows its frequency).
    const rendered = generator.renderAgreementPDF.mock.calls.at(-1)[0];
    expect(rendered.lease.paymentFrequency).toBe(lease.paymentFrequency);
    expect(rendered.lease.rentAmount).toBe(550000);

    const old = await Lease.findById(lease._id);
    expect(old.status).toBe("Active");
    expect(old.renewedTo).toBeNull();
    const after = await Unit.findById(unit._id);
    expect(after.status).toBe("Occupied");
    expect(after.tenant.toString()).toBe(tenant._id.toString());
  });

  test("the tenant is emailed a link to sign the renewal", async () => {
    const res = await renew();
    expect(res.body.emailSent).toBe(true);
    const mail = transporter.sendMail.mock.calls.at(-1)[0];
    expect(mail.to).toBe("renewtenant@test.com");
    expect(mail.subject).toMatch(/renewal/i);
    expect(mail.html).toContain(`/home/agreement?lease=${res.body.data._id}`);
    expect(mail.html).toContain("Review and sign");
  });

  test("one signature leaves both leases as they are", async () => {
    const { body } = await renew();
    const res = await sign(body.data._id, "tenant");
    expect(res.status).toBe(200);
    expect(res.body.data.leaseActivated).toBe(false);
    expect((await Lease.findById(body.data._id)).status).toBe("Pending");
    expect((await Lease.findById(lease._id)).status).toBe("Active");
  });

  test("both signatures activate the renewal and mark the current lease Renewed", async () => {
    const { body } = await renew();
    const renewalId = body.data._id;
    await sign(renewalId, "tenant");
    const res = await sign(renewalId, "landlord");
    expect(res.status).toBe(200);
    expect(res.body.data.leaseActivated).toBe(true);

    expect((await Lease.findById(renewalId)).status).toBe("Active");
    const old = await Lease.findById(lease._id);
    expect(old.status).toBe("Renewed");
    expect(old.renewedTo.toString()).toBe(renewalId);

    // Same occupant, still occupied.
    const after = await Unit.findById(unit._id);
    expect(after.status).toBe("Occupied");
    expect(after.tenant.toString()).toBe(tenant._id.toString());

    const agreement = await RentalAgreement.findOne({ lease: renewalId });
    expect(agreement.isLocked).toBe(true);
    const activated = await AgreementAudit.findOne({ agreement: agreement._id, event: "LEASE_ACTIVATED" });
    expect(activated.metadata.renewedFrom).toBe(lease._id.toString());
  });

  test("400 — one renewal at a time; cancelling it allows another", async () => {
    const first = await renew();
    expect(first.status).toBe(201);
    const second = await renew();
    expect(second.status).toBe(400);
    expect(second.body.message).toMatch(/already has a renewal awaiting signatures/i);

    const cancel = await api.patch(`/api/leases/${first.body.data._id}/cancel`, {}, token);
    expect(cancel.status).toBe(200);
    expect((await RentalAgreement.findOne({ lease: first.body.data._id })).status).toBe("Void");
    expect((await Lease.findById(lease._id)).status).toBe("Active");

    const third = await renew();
    expect(third.status).toBe(201);
  });

  test("two renewals at once: one is created, the other refused", async () => {
    const results = await Promise.all([renew(), renew()]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
    expect(await Lease.countDocuments({ renewedFrom: lease._id })).toBe(1);
  });

  test("terminating the current lease cancels its pending renewal", async () => {
    const { body } = await renew();
    const res = await api.patch(`/api/leases/${lease._id}/terminate`, { reason: "Moving out" }, token);
    expect(res.status).toBe(200);
    expect((await Lease.findById(body.data._id)).status).toBe("Cancelled");
    expect((await RentalAgreement.findOne({ lease: body.data._id })).status).toBe("Void");
    // It can no longer be signed back into the unit.
    const signRes = await sign(body.data._id, "landlord");
    expect(signRes.status).toBe(400);
    expect((await Unit.findById(unit._id)).status).toBe("Vacant");
  });

  test("an upload failure keeps the renewal, flags the agreement and sends no email", async () => {
    generator.uploadAgreementPDF.mockRejectedValueOnce(new Error("Cloudinary unavailable"));
    const res = await renew();
    expect(res.status).toBe(201);
    expect(res.body.agreement.documentStatus).toBe("needs_regeneration");
    expect(res.body.emailSent).toBe(false);
    expect(transporter.sendMail).not.toHaveBeenCalled();
    const signRes = await sign(res.body.data._id, "tenant");
    expect(signRes.status).toBe(400);
  });

  test("a PDF render failure creates nothing", async () => {
    generator.renderAgreementPDF.mockRejectedValueOnce(new Error("LibreOffice PDF conversion failed"));
    const res = await renew();
    expect(res.status).toBe(500);
    expect(await Lease.countDocuments({ renewedFrom: lease._id })).toBe(0);
    expect(await RentalAgreement.countDocuments()).toBe(0);
    expect((await Lease.findById(lease._id)).status).toBe("Active");
  });

  test("400 — refused without a verified payout account, creating nothing", async () => {
    await require("../../../src/models/PayoutAccount").updateOne({ landlord: landlord._id }, { $set: { status: "pending" } });
    const res = await renew();
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Set up your payout account in Settings first. Rent is paid into it.");
    expect(await Lease.countDocuments({ renewedFrom: lease._id })).toBe(0);
  });
});
