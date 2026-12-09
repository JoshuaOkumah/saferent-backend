// const Lease = require("../models/Lease");

// /**
//  * Auto-generate a lease number: LS-2026-0001
//  * Pads to 4 digits, increments per year.
//  */
// const generateLeaseNumber = async () => {
//   const year = new Date().getFullYear();
//   const prefix = `LS-${year}-`;

//   // Find the latest lease for this year
//   const latest = await Lease.findOne(
//     { leaseNumber: new RegExp(`^${prefix}`) },
//     { leaseNumber: 1 },
//     { sort: { leaseNumber: -1 } },
//   );

//   let nextNumber = 1;
//   if (latest) {
//     const parts = latest.leaseNumber.split("-");
//     nextNumber = parseInt(parts[2], 10) + 1;
//   }

//   return `${prefix}${String(nextNumber).padStart(4, "0")}`;
// };

// /**
//  * Check if a unit has an active or pending lease.
//  * Returns the conflicting lease or null.
//  */
// const getActiveLeaseForUnit = async (unitId) => {
//   return Lease.findOne({
//     unit: unitId,
//     status: { $in: ["Active", "Pending"] },
//   });
// };

// /**
//  * Check for overlapping lease dates on a unit.
//  * Used to block: Unit was rented Jan–Dec 2025, can't create another lease for March 2025.
//  */
// const hasOverlappingLease = async (
//   unitId,
//   startDate,
//   endDate,
//   excludeLeaseId = null,
// ) => {
//   const query = {
//     unit: unitId,
//     status: { $nin: ["Cancelled", "Terminated"] },
//     $or: [
//       // New lease starts inside an existing lease
//       { startDate: { $lte: startDate }, endDate: { $gte: startDate } },
//       // New lease ends inside an existing lease
//       { startDate: { $lte: endDate }, endDate: { $gte: endDate } },
//       // New lease completely wraps an existing lease
//       { startDate: { $gte: startDate }, endDate: { $lte: endDate } },
//     ],
//   };

//   if (excludeLeaseId) {
//     query._id = { $ne: excludeLeaseId };
//   }

//   const clash = await Lease.findOne(query);
//   return !!clash;
// };

// module.exports = {
//   generateLeaseNumber,
//   getActiveLeaseForUnit,
//   hasOverlappingLease,
// };

const mongoose = require("mongoose");
const Lease = require("../models/Lease");
const User = require("../models/User");
const { nextSequence, maxNumericSuffix } = require("../utils/counter");

/**
 * Next lease number, LS-YYYY-0001. Drawn from an atomic per-year counter
 * so concurrent requests never get the same number.
 */
const generateLeaseNumber = async () => {
  const year = new Date().getFullYear();
  const prefix = `LS-${year}-`;

  const nextNumber = await nextSequence(`leaseNumber:${year}`, () =>
    maxNumericSuffix(Lease, "leaseNumber", prefix),
  );

  return `${prefix}${String(nextNumber).padStart(4, "0")}`;
};

/**
 * Returns any lease that blocks a new one from being created on this unit.
 * Blocks on: Active, Pending
 * Does NOT block on: Terminated, Cancelled, Expired, Renewed, Draft
 */
const getActiveLeaseForUnit = async (unitId) => {
  return Lease.findOne({
    unit: unitId,
    status: { $in: ["Active", "Pending"] },
  });
};

/**
 * Check for overlapping lease dates on a unit.
 * Ignores cancelled and terminated leases — those dates are free again.
 */
const hasOverlappingLease = async (
  unitId,
  startDate,
  endDate,
  excludeLeaseId = null,
) => {
  const query = {
    unit: unitId,
    status: { $nin: ["Cancelled", "Terminated", "Void"] },
    $or: [
      { startDate: { $lte: startDate }, endDate: { $gte: startDate } },
      { startDate: { $lte: endDate }, endDate: { $gte: endDate } },
      { startDate: { $gte: startDate }, endDate: { $lte: endDate } },
    ],
  };

  if (excludeLeaseId) query._id = { $ne: excludeLeaseId };

  const clash = await Lease.findOne(query);
  return !!clash;
};

/**
 * The lease, if the signed-in user may see it: its landlord, its tenant, or
 * (when allowed) an admin. Anyone else gets null, which callers turn into a
 * 404, so a lease that exists but isn't yours looks the same as one that
 * doesn't. `user` is req.user ({ id, role }).
 */
const findLeaseForUser = async (
  leaseId,
  user,
  { allowAdmin = true, allowTenant = true } = {},
) => {
  if (!mongoose.isValidObjectId(leaseId)) return null;

  if (user.role === "admin") {
    return allowAdmin ? Lease.findById(leaseId) : null;
  }
  if (user.role === "landlord") {
    return Lease.findOne({ _id: leaseId, landlord: user.id });
  }
  if (user.role === "tenant" && allowTenant) {
    const account = await User.findById(user.id).select("tenantProfile");
    if (!account?.tenantProfile) return null;
    return Lease.findOne({ _id: leaseId, tenant: account.tenantProfile });
  }
  return null;
};

module.exports = {
  generateLeaseNumber,
  getActiveLeaseForUnit,
  hasOverlappingLease,
  findLeaseForUser,
};
