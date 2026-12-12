require("../helpers/mocks");
const { api } = require("../helpers/request");
const { setupTestDB } = require("../helpers/db");
const { createFullStack } = require("../factories");
const RentalAgreement = require("../../../src/models/RentalAgreement");
const AgreementAudit = require("../../../src/models/AgreementAudit");

// A signature refused by the integrity check is recorded in the audit trail,
// even though the signing transaction it happens in is rolled back.

setupTestDB();

describe("Document integrity failures are audited", () => {
  let stack;

  beforeEach(async () => {
    stack = await createFullStack();
    // The document no longer matches the version it was issued as.
    await RentalAgreement.updateOne(
      { lease: stack.lease._id },
      { $set: { "document.documentHash": "tampered-hash" } },
    );
  });

  const failures = () =>
    AgreementAudit.find({ event: "DOCUMENT_INTEGRITY_FAILED" });

  test("409 and a DOCUMENT_INTEGRITY_FAILED event naming the tenant and both hashes", async () => {
    const res = await api.patch(
      `/api/agreements/${stack.lease._id}/tenant-sign`,
      { nonce: "integrity-tenant", timezone: "Africa/Lagos" },
      stack.tenantToken,
    );
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/integrity check failed/i);

    const [event] = await failures();
    expect(event).toBeTruthy();
    expect(event.actorRole).toBe("tenant");
    expect(event.actor.toString()).toBe(stack.tenantUser._id.toString());
    expect(event.agreementVersion).toBe(1);
    expect(event.documentHash).toBe("tampered-hash");
    expect(event.metadata.expectedHash).toBe("testhash123abc");
    expect(event.metadata.actualHash).toBe("tampered-hash");

    // The signature itself was not recorded.
    const agreement = await RentalAgreement.findOne({ lease: stack.lease._id });
    expect(agreement.tenantSignature?.signedAt).toBeFalsy();
    expect(await AgreementAudit.countDocuments({ event: "TENANT_SIGNED" })).toBe(0);
  });

  test("the landlord's refused attempt is recorded too, once per attempt", async () => {
    for (const nonce of ["integrity-l1", "integrity-l2"]) {
      const res = await api.patch(
        `/api/agreements/${stack.lease._id}/landlord-sign`,
        { nonce, timezone: "Africa/Lagos" },
        stack.landlordToken,
      );
      expect(res.status).toBe(409);
    }
    const events = await failures();
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.actorRole === "landlord")).toBe(true);
  });

  test("it appears in the landlord's audit trail", async () => {
    await api.patch(
      `/api/agreements/${stack.lease._id}/tenant-sign`,
      { nonce: "integrity-trail", timezone: "Africa/Lagos" },
      stack.tenantToken,
    );
    const res = await api.get(`/api/agreements/${stack.lease._id}/audit`, stack.landlordToken);
    expect(res.status).toBe(200);
    const events = (res.body.data.events ?? res.body.data).map((e) => e.event);
    expect(events).toContain("DOCUMENT_INTEGRITY_FAILED");
  });

  test("a sound document writes no failure event", async () => {
    await RentalAgreement.updateOne(
      { lease: stack.lease._id },
      { $set: { "document.documentHash": "testhash123abc" } },
    );
    const res = await api.patch(
      `/api/agreements/${stack.lease._id}/tenant-sign`,
      { nonce: "integrity-ok", timezone: "Africa/Lagos" },
      stack.tenantToken,
    );
    expect(res.status).toBe(200);
    expect(await failures()).toHaveLength(0);
  });
});
