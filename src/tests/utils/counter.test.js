require("../helpers/mocks");
const { setupTestDB } = require("../helpers/db");
const Counter = require("../../../src/models/Counter");
const Lease = require("../../../src/models/Lease");
const RentalAgreement = require("../../../src/models/RentalAgreement");
const {
  nextSequence,
  maxNumericSuffix,
} = require("../../../src/utils/counter");
const { generateLeaseNumber } = require("../../../src/services/lease.service");
const { generateAgreementReference } = require("../../../src/utils/crypto");

setupTestDB();

const year = new Date().getFullYear();

describe("Atomic counters", () => {
  test("nextSequence starts at 1 and counts up", async () => {
    expect(await nextSequence("test:a")).toBe(1);
    expect(await nextSequence("test:a")).toBe(2);
    expect(await nextSequence("test:b")).toBe(1);
  });

  test("20 concurrent first calls get 20 distinct consecutive values", async () => {
    const values = await Promise.all(
      Array.from({ length: 20 }, () => nextSequence("test:race", async () => 0)),
    );
    expect(new Set(values).size).toBe(20);
    expect([...values].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
  });

  test("20 concurrent lease numbers are unique, consecutive and keep LS-YYYY-0001", async () => {
    const numbers = await Promise.all(
      Array.from({ length: 20 }, () => generateLeaseNumber()),
    );
    expect(new Set(numbers).size).toBe(20);
    numbers.forEach((n) => expect(n).toMatch(new RegExp(`^LS-${year}-\\d{4}$`)));
    expect([...numbers].sort()[0]).toBe(`LS-${year}-0001`);
    expect([...numbers].sort()[19]).toBe(`LS-${year}-0020`);
  });

  test("20 concurrent agreement references are unique and keep RS-AGR-YYYY-000001", async () => {
    const refs = await Promise.all(
      Array.from({ length: 20 }, () =>
        generateAgreementReference(RentalAgreement),
      ),
    );
    expect(new Set(refs).size).toBe(20);
    refs.forEach((r) =>
      expect(r).toMatch(new RegExp(`^RS-AGR-${year}-\\d{6}$`)),
    );
    expect([...refs].sort()[0]).toBe(`RS-AGR-${year}-000001`);
  });

  test("a new counter continues from existing data, compared numerically", async () => {
    // Inserted raw so no counter exists yet. 10000 sorts below 9999 as a
    // string; the seed must still pick 10000.
    await Lease.collection.insertMany([
      { leaseNumber: `LS-${year}-9999` },
      { leaseNumber: `LS-${year}-10000` },
      { leaseNumber: `LS-${year - 1}-50000` },
    ]);
    expect(await maxNumericSuffix(Lease, "leaseNumber", `LS-${year}-`)).toBe(
      10000,
    );
    expect(await Counter.findById(`leaseNumber:${year}`)).toBeNull();
    expect(await generateLeaseNumber()).toBe(`LS-${year}-10001`);
    expect(await generateLeaseNumber()).toBe(`LS-${year}-10002`);
  });

  test("the seed runs once; later calls only increment", async () => {
    const seed = jest.fn(async () => 41);
    expect(await nextSequence("test:seed", seed)).toBe(42);
    expect(await nextSequence("test:seed", seed)).toBe(43);
    expect(seed).toHaveBeenCalledTimes(1);
  });
});
