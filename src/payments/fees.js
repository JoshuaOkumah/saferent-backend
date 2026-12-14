// What a rent payment costs and where the money goes. Pure; every amount is
// an integer number of kobo.
//
//   tenant pays       = instalment + ₦150 service fee
//   commission        = 5% of the instalment, to the nearest kobo
//   landlord receives = instalment − commission − any recovery (see below)
//   platform_fee      = commission + ₦150 + any recovery   (sent to Bachs)
//
// Bachs's processing fee and the ₦50 payout fee come out of RentSafe's share;
// they are recorded from Bachs, never computed here.
//
// Recovery: money a landlord owes RentSafe (a refund or lost dispute after
// their share was paid out) is taken from their next payments by raising the
// platform fee, never more than half of the landlord's share of one payment.

const { assertKobo } = require("./money");

const COMMISSION_PERCENT = 5;
const TENANT_FEE_KOBO = 15000; // ₦150
const MAX_RECOVERY_SHARE = 0.5;

/** Round-half-up percentage of an integer, in integers only. */
const percentOf = (kobo, percent) => Math.floor((kobo * percent + 50) / 100);

const computeFees = (instalmentKobo, { owedKobo = 0 } = {}) => {
  assertKobo(instalmentKobo);
  assertKobo(owedKobo);
  if (instalmentKobo === 0) throw new RangeError("Instalment must be more than zero");

  const commission = percentOf(instalmentKobo, COMMISSION_PERCENT);
  const tenantFee = TENANT_FEE_KOBO;
  const shareBeforeRecovery = instalmentKobo - commission;
  const maxRecovery = Math.floor(shareBeforeRecovery * MAX_RECOVERY_SHARE);
  const recovered = Math.min(owedKobo, maxRecovery);

  return {
    instalment: instalmentKobo,
    commission,
    tenantFee,
    total: instalmentKobo + tenantFee,
    recovered,
    landlordShare: shareBeforeRecovery - recovered,
    platformFee: commission + tenantFee + recovered,
  };
};

module.exports = { computeFees, COMMISSION_PERCENT, TENANT_FEE_KOBO, MAX_RECOVERY_SHARE };
