const request = require("supertest");
const app = require("../../../src/app");
const User = require("../../../src/models/User");
const PayoutAccount = require("../../../src/models/PayoutAccount");
const { generateToken } = require("../../../src/utils/jwt");

/**
 * A landlord's payout account, straight into the DB (the Bachs flow is tested
 * in tests/payments). status defaults to "verified", the state that lets a
 * landlord onboard tenants, create leases and renew them.
 */
const createPayoutAccount = async (landlordId, overrides = {}) =>
  PayoutAccount.create({
    landlord: landlordId,
    bachsAccountId: `acct_test_${landlordId}`,
    status: "verified",
    bachsDestinationId: `pd_test_${landlordId}`,
    bankName: "Guaranty Trust Bank",
    last4: "1234",
    accountName: "TEST LANDLORD",
    nameCheck: "match",
    verifiedAt: new Date(),
    payoutSchedule: "daily",
    ...overrides,
  });

/**
 * Create a landlord User directly in DB (bypasses OTP).
 * Returns the user document. Comes with a verified payout account; pass
 * { payoutAccount: null } for none, or { payoutAccount: { status: "pending" } }.
 */
const createLandlord = async ({ payoutAccount, ...overrides } = {}) => {
  const data = {
    name: overrides.name || "Test Landlord",
    email: overrides.email || "landlord@test.com",
    phone: overrides.phone || "08012345678",
    password: overrides.password || "Landlord@Test1",
    role: "landlord",
    provider: "local",
    isVerified: true,
    accountStatus: "Active",
    // The old profile bank account: still stored, no longer used for rent.
    bankAccount: {
      bankName: "Zenith Bank",
      accountNumber: "2012345678",
      accountName: "Test Landlord",
    },
    ...overrides,
  };
  const landlord = await User.create(data);
  if (payoutAccount !== null) await createPayoutAccount(landlord._id, payoutAccount);
  return landlord;
};

/**
 * Create a second landlord for cross-authorization tests.
 */
const createOtherLandlord = async (overrides = {}) => {
  return createLandlord({
    name: "Other Landlord",
    email: "other@test.com",
    phone: "08087654321",
    ...overrides,
  });
};

/**
 * Create a tenant User account directly in DB.
 * Usually you'd use the full onboarding flow — this is for unit tests.
 */
const createTenantUser = async (tenantProfileId, overrides = {}) => {
  return User.create({
    name: overrides.name || "Test Tenant",
    email: overrides.email || "tenant@test.com",
    phone: overrides.phone || "08099887766",
    password: overrides.password || "Tenant@Test1",
    role: "tenant",
    provider: "local",
    isVerified: true,
    accountStatus: "Active",
    tenantProfile: tenantProfileId,
    ...overrides,
  });
};

/**
 * Generate a JWT for a user — no HTTP call needed.
 */
const getTokenForUser = (user) => {
  return generateToken({ id: user._id, role: user.role });
};

/**
 * Get a landlord + their auth token in one call.
 */
const getLandlordWithToken = async (overrides = {}) => {
  const landlord = await createLandlord(overrides);
  const token = getTokenForUser(landlord);
  return { landlord, token };
};

/**
 * Get a tenant user + their auth token.
 */
const getTenantWithToken = async (tenantProfileId, overrides = {}) => {
  const tenantUser = await createTenantUser(tenantProfileId, overrides);
  const token = getTokenForUser(tenantUser);
  return { tenantUser, token };
};

/**
 * Auth header helper for supertest requests.
 */
const authHeader = (token) => ({ Authorization: `Bearer ${token}` });

module.exports = {
  createPayoutAccount,
  createLandlord,
  createOtherLandlord,
  createTenantUser,
  getTokenForUser,
  getLandlordWithToken,
  getTenantWithToken,
  authHeader,
};
