// A lease's rentAmount is the ANNUAL rent. What a tenant pays each billing
// period is that amount divided by the periods in a year, to the kobo.

const PERIODS_PER_YEAR = {
  Monthly: 12,
  Quarterly: 4,
  Biannually: 2,
  Annually: 1,
};

const periodsPerYear = (paymentFrequency) =>
  PERIODS_PER_YEAR[paymentFrequency] || 1;

/**
 * The amount due each billing period, e.g. ₦850,000 a year monthly → ₦70,833.33.
 * Only a divided amount is rounded to the kobo: an annual lease passes its rent
 * through unchanged, so a malformed stored amount still fails the charge check.
 */
const instalmentAmount = (lease) => {
  const periods = periodsPerYear(lease.paymentFrequency);
  if (periods === 1) return lease.rentAmount;
  return Math.round((lease.rentAmount / periods) * 100) / 100;
};

module.exports = { PERIODS_PER_YEAR, periodsPerYear, instalmentAmount };
