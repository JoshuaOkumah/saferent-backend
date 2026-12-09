require("../helpers/mocks");
const { api } = require("../helpers/request");
const { setupTestDB } = require("../helpers/db");
const { createFullStack } = require("../factories");
const Lease = require("../../../src/models/Lease");

// The lease API exposes the rent in words exactly as the agreement prints it,
// so the app shows the same phrase instead of computing its own.

setupTestDB();

describe("Rent in words on the lease API", () => {
  let stack;

  beforeEach(async () => {
    stack = await createFullStack();
    await Lease.updateOne(
      { _id: stack.lease._id },
      { $set: { rentAmount: 850000, paymentFrequency: "Monthly" } },
    );
  });

  const RENT = "Eight Hundred and Fifty Thousand Naira Only";
  const MONTHLY = "Seventy Thousand Eight Hundred and Thirty Three Naira and Thirty Three Kobo Only";

  test("GET /api/leases/:id", async () => {
    const res = await api.get(`/api/leases/${stack.lease._id}`, stack.landlordToken);
    expect(res.status).toBe(200);
    expect(res.body.data.rentAmountInWords).toBe(RENT);
    expect(res.body.data.instalmentAmountInWords).toBe(MONTHLY);
    // No extra "id" alongside "_id".
    expect(res.body.data.id).toBeUndefined();
  });

  test("GET /api/leases", async () => {
    const res = await api.get("/api/leases", stack.landlordToken);
    expect(res.body.data[0].rentAmountInWords).toBe(RENT);
  });

  test("the lease inside GET /api/agreements/:leaseId", async () => {
    const res = await api.get(`/api/agreements/${stack.lease._id}`, stack.tenantToken);
    expect(res.status).toBe(200);
    expect(res.body.data.lease.rentAmountInWords).toBe(RENT);
    expect(res.body.data.lease.instalmentAmountInWords).toBe(MONTHLY);
  });

  test("the tenant's GET /api/tenants/me", async () => {
    const res = await api.get("/api/tenants/me", stack.tenantToken);
    expect(res.body.data.leaseHistory[0].rentAmountInWords).toBe(RENT);
  });

  test("an annual lease's instalment is the whole rent", async () => {
    await Lease.updateOne({ _id: stack.lease._id }, { $set: { paymentFrequency: "Annually" } });
    const res = await api.get(`/api/leases/${stack.lease._id}`, stack.landlordToken);
    expect(res.body.data.instalmentAmountInWords).toBe(RENT);
  });
});
