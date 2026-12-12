require("../helpers/mocks");
const { api } = require("../helpers/request");
const { setupTestDB } = require("../helpers/db");
const { createFullStack } = require("../factories");
const Lease = require("../../../src/models/Lease");

// GET /api/tenants/me: the landlord is populated on every lease, so a tenant
// with only a pending lease knows who they're signing with.

setupTestDB();

describe("GET /api/tenants/me", () => {
  let stack;

  beforeEach(async () => {
    stack = await createFullStack();
  });

  test("a pending lease carries its landlord's name, email and phone", async () => {
    const res = await api.get("/api/tenants/me", stack.tenantToken);
    expect(res.status).toBe(200);
    expect(res.body.data.activeLease).toBeNull();

    const [pending] = res.body.data.leaseHistory;
    expect(pending.status).toBe("Pending");
    expect(pending.landlord).toEqual({
      _id: stack.landlord._id.toString(),
      name: stack.landlord.name,
      email: stack.landlord.email,
      phone: stack.landlord.phone,
    });
  });

  test("only those three fields: nothing private about the landlord", async () => {
    const res = await api.get("/api/tenants/me", stack.tenantToken);
    const landlord = res.body.data.leaseHistory[0].landlord;
    expect(Object.keys(landlord).sort()).toEqual(["_id", "email", "name", "phone"]);
  });

  test("the active lease still carries its landlord too", async () => {
    await Lease.updateOne({ _id: stack.lease._id }, { $set: { status: "Active" } });
    const res = await api.get("/api/tenants/me", stack.tenantToken);
    expect(res.body.data.activeLease.landlord.name).toBe(stack.landlord.name);
    expect(res.body.data.leaseHistory[0].landlord.name).toBe(stack.landlord.name);
  });
});
