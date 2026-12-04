require("../helpers/mocks");
const { api } = require("../helpers/request");
const { setupTestDB } = require("../helpers/db");
const { createLandlord, getTokenForUser } = require("../helpers/auth");

setupTestDB();

describe("authenticated account status", () => {
  test("403 — a suspended user cannot continue using an existing JWT", async () => {
    const user = await createLandlord({ accountStatus: "Suspended" });
    const response = await api.get("/api/auth/me", getTokenForUser(user));
    expect(response.status).toBe(403);
    expect(response.body.message).toMatch(/suspended/i);
  });
});
