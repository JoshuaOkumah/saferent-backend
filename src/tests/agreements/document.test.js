require("../helpers/mocks");
jest.mock("../../../src/services/agreementDocument.service.js", () => ({
  fetchAgreementPdf: jest.fn(),
}));

const request = require("supertest");
const app = require("../../../src/app");
const { setupTestDB } = require("../helpers/db");
const { getLandlordWithToken } = require("../helpers/auth");
const { createFullStack } = require("../factories");
const RentalAgreement = require("../../../src/models/RentalAgreement");
const AgreementAudit = require("../../../src/models/AgreementAudit");
const { fetchAgreementPdf } = require("../../../src/services/agreementDocument.service");
const { sha256 } = require("../../../src/utils/crypto");

// GET /api/agreements/:leaseId/document: the agreement PDF, fetched privately
// from Cloudinary and checked against the stored hash, for the lease's parties.

setupTestDB();

const PDF = Buffer.from("%PDF-1.7 test agreement");

const binary = (res, done) => {
  const chunks = [];
  res.on("data", (c) => chunks.push(c));
  res.on("end", () => done(null, Buffer.concat(chunks)));
};

const getDocument = (leaseId, token, query = "") =>
  request(app)
    .get(`/api/agreements/${leaseId}/document${query}`)
    .set("Authorization", `Bearer ${token}`)
    .buffer(true)
    .parse(binary);

describe("GET /api/agreements/:leaseId/document", () => {
  let stack;

  beforeEach(async () => {
    stack = await createFullStack();
    await RentalAgreement.updateOne(
      { lease: stack.lease._id },
      { $set: { "document.documentHash": sha256(PDF), documentStatus: "ready" } },
    );
    fetchAgreementPdf.mockReset();
    fetchAgreementPdf.mockResolvedValue(PDF);
  });

  test("200 — the landlord gets the PDF inline", async () => {
    const res = await getDocument(stack.lease._id, stack.landlordToken);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    expect(res.headers["content-disposition"]).toBe(
      `inline; filename="${stack.agreement.agreementReference}.pdf"`,
    );
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(Buffer.compare(res.body, PDF)).toBe(0);
    expect(fetchAgreementPdf).toHaveBeenCalledWith({
      publicId: "rentsafe/agreements/test-doc",
      resourceType: "raw",
    });
    // Viewing is already audited by GET /:leaseId; reading the file isn't a download.
    expect(await AgreementAudit.countDocuments({ event: "DOCUMENT_DOWNLOADED" })).toBe(0);
  });

  test("200 — the tenant gets it too", async () => {
    const res = await getDocument(stack.lease._id, stack.tenantToken);
    expect(res.status).toBe(200);
    expect(Buffer.compare(res.body, PDF)).toBe(0);
  });

  test("?download=1 sends an attachment and records DOCUMENT_DOWNLOADED", async () => {
    const res = await getDocument(stack.lease._id, stack.tenantToken, "?download=1");
    expect(res.status).toBe(200);
    expect(res.headers["content-disposition"]).toMatch(/^attachment; filename=/);
    const event = await AgreementAudit.findOne({ event: "DOCUMENT_DOWNLOADED" });
    expect(event.actorRole).toBe("tenant");
    expect(event.documentHash).toBe(sha256(PDF));
  });

  test("404 — another landlord", async () => {
    const { token } = await getLandlordWithToken({ email: "other@test.com" });
    const res = await getDocument(stack.lease._id, token);
    expect(res.status).toBe(404);
    expect(fetchAgreementPdf).not.toHaveBeenCalled();
  });

  test("409 — the document needs regenerating", async () => {
    await RentalAgreement.updateOne(
      { lease: stack.lease._id },
      { $set: { documentStatus: "needs_regeneration" } },
    );
    const res = await getDocument(stack.lease._id, stack.landlordToken);
    expect(res.status).toBe(409);
    expect(fetchAgreementPdf).not.toHaveBeenCalled();
  });

  test("409 — the stored file doesn't match the hash, and it's audited", async () => {
    fetchAgreementPdf.mockResolvedValue(Buffer.from("%PDF-tampered"));
    const res = await getDocument(stack.lease._id, stack.tenantToken);
    expect(res.status).toBe(409);
    expect(JSON.parse(res.body.toString()).message).toMatch(/integrity check failed/i);
    const event = await AgreementAudit.findOne({ event: "DOCUMENT_INTEGRITY_FAILED" });
    expect(event).not.toBeNull();
    expect(event.actorRole).toBe("tenant");
  });

  test("502 — Cloudinary refuses", async () => {
    fetchAgreementPdf.mockRejectedValue(Object.assign(new Error("401"), { status: 401 }));
    const res = await getDocument(stack.lease._id, stack.landlordToken);
    expect(res.status).toBe(502);
  });

  test("401 — no token", async () => {
    const res = await request(app).get(`/api/agreements/${stack.lease._id}/document`);
    expect(res.status).toBe(401);
  });
});
