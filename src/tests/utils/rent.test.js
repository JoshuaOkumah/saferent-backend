const { instalmentAmount } = require("../../../src/utils/rent");
const { computeAmountDue } = require("../../../src/services/paymentService");

// A lease's rentAmount is the annual rent; each billing period owes its share.
describe("instalmentAmount", () => {
  const lease = (paymentFrequency, rentAmount = 850000) => ({ rentAmount, paymentFrequency });

  test.each([
    ["Monthly", 70833.33],
    ["Quarterly", 212500],
    ["Biannually", 425000],
    ["Annually", 850000],
  ])("%s", (frequency, expected) => {
    expect(instalmentAmount(lease(frequency))).toBe(expected);
  });

  test("rounds to the kobo", () => {
    expect(instalmentAmount(lease("Monthly", 1000000))).toBe(83333.33);
  });

  test("payments charge the instalment, not the annual rent", () => {
    expect(computeAmountDue(lease("Monthly", 1200000))).toBe(100000);
    expect(computeAmountDue(lease("Annually", 1200000))).toBe(1200000);
  });
});
