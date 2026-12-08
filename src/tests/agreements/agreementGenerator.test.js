// The agreement's dates must come from the lease, never from today's date.
const {
  buildPlaceholders,
  applyPlaceholders,
} = require("../../../src/services/agreementGenerator.service");

const landlord = { _id: "landlord-1", name: "Chukwuma Nwosu" };
const tenant = { _id: "tenant-1", firstName: "Adaeze", lastName: "Okafor" };
const property = {
  _id: "property-1",
  name: "Umuchima Court",
  address: "14 Umuchima Road",
  city: "Owerri",
  state: "Imo",
};
const unit = { unitNumber: "Flat 3B" };

// Local-time dates, so the day and month don't shift with the test machine's zone.
const lease = (startDate, endDate) => ({
  startDate,
  endDate,
  rentAmount: 850000,
  paymentFrequency: "Annually",
  rentDueDay: 1,
  gracePeriod: 7,
  noticePeriod: 30,
});

// The blanks exactly as they appear in the templates' document.xml.
const TEMPLATE_XML =
  "<w:t> is made on the ___ day of ________ 20__</w:t>" +
  "<w:t>2.1 This tenancy shall commence on the ___ day of ________ 20__ and shall expire on the ___ day of ________ 20__, being a period of twelve (12) calendar months</w:t>";

const fill = (l) =>
  applyPlaceholders(
    TEMPLATE_XML,
    buildPlaceholders({
      lease: l,
      landlord,
      tenant,
      property,
      unit,
      agreementReference: "RS-AGR-TEST",
    }),
  );

describe("agreement dates", () => {
  afterEach(() => jest.useRealTimers());

  test("uses the lease's own years, not the current year", () => {
    jest.useFakeTimers({ now: new Date(2026, 11, 8) });
    const xml = fill(lease(new Date(2027, 0, 1), new Date(2027, 11, 31)));

    expect(xml).toContain("is made on the 1 day of January 2027");
    expect(xml).toContain("shall commence on the 1 day of January 2027");
    expect(xml).toContain("shall expire on the 31 day of December 2027");
    expect(xml).not.toMatch(/2026|2028|NaN|20__|___/);
  });

  test("gives the expiry its own year when the lease crosses a year", () => {
    jest.useFakeTimers({ now: new Date(2027, 2, 15) });
    const xml = fill(lease(new Date(2027, 6, 1), new Date(2028, 5, 30)));

    expect(xml).toContain("is made on the 1 day of July 2027");
    expect(xml).toContain("shall commence on the 1 day of July 2027");
    expect(xml).toContain("shall expire on the 30 day of June 2028");
  });

  test("fills commencement and expiry with different dates", () => {
    // The general "the ___ day of" pattern must not swallow the expiry blank.
    const xml = fill(lease(new Date(2027, 0, 1), new Date(2027, 11, 31)));
    expect(xml).not.toContain("shall expire on the 1 day of January");
  });

  test("exposes four-digit years alongside the two-digit ones", () => {
    const placeholders = buildPlaceholders({
      lease: lease(new Date(2027, 0, 1), new Date(2028, 0, 1)),
      landlord,
      tenant,
      property,
      unit,
      agreementReference: "RS-AGR-TEST",
    });
    expect(placeholders["{{startDateFullYear}}"]).toBe("2027");
    expect(placeholders["{{endDateFullYear}}"]).toBe("2028");
    expect(placeholders["{{startDateYear}}"]).toBe("27");
  });
});
