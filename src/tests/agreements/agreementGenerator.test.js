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

// ─── Parties and amounts ─────────────────────────────────────────────────────

// Paragraphs as they appear in the monthly template's document.xml.
const party = (heading, lines) =>
  `<w:p><w:r><w:t>${heading}</w:t></w:r>${lines
    .map((l) => `<w:r><w:br/><w:t>${l}</w:t></w:r>`)
    .join("")}</w:p>`;
const PARTIES_XML =
  party("LANDLORD", [
    "Name: ______________________________________",
    "Address: ____________________________________",
    "Phone Number: _______________________________",
    "NIN: _______________________________________",
  ]) +
  `<w:p><w:r><w:t>TENANT</w:t></w:r><w:r><w:br/><w:t>Name: ______________________________________</w:t></w:r><w:r><w:br/><w:t>Address (current): ____________________________</w:t></w:r><w:r><w:br/><w:t>Phone Number: _______________________________</w:t></w:r><w:r><w:br/><w:t>NIN: _______________________________________</w:t></w:r><w:r><w:t>RentSafe</w:t></w:r><w:r><w:t xml:space="preserve"> Tenant ID: __________________________</w:t></w:r></w:p>` +
  party("TENANT", ["Signature: ___________________", "Name: ______________________", "Date: _______________________"]) +
  party("WITNESS 1", ["Name: ______________________", "Signature: ___________________"]);

const RENT_XML =
  "<w:p><w:r><w:t>₦______________</w:t></w:r><w:r><w:t xml:space=\"preserve\"> (_______________ Naira only), payable in equal monthly instalments of </w:t></w:r><w:r><w:t>₦______________</w:t></w:r><w:r><w:t xml:space=\"preserve\"> per month.</w:t></w:r></w:p>";

const generate = (xml, { leaseOverrides = {}, landlordOverrides = {} } = {}) =>
  applyPlaceholders(
    xml,
    buildPlaceholders({
      lease: { ...lease(new Date(2027, 0, 1), new Date(2027, 11, 31)), ...leaseOverrides },
      landlord: { ...landlord, phone: "08031234567", address: "2 Wetheral Road", ...landlordOverrides },
      tenant: { ...tenant, phone: "08030000000", workAddress: "5 Douglas Road", governmentIdNumber: "12345678901" },
      property,
      unit,
      agreementReference: "RS-AGR-TEST",
    }),
  );
const paragraphs = (xml) => xml.match(/<w:p>[\s\S]*?<\/w:p>/g);
const text = (para) => (para.match(/<w:t[^>]*>[^<]*<\/w:t>/g) || []).map((t) => t.replace(/<[^>]+>/g, "")).join("|");

describe("agreement parties", () => {
  test("fills each party block with that party's own details", () => {
    const [landlordBlock, tenantBlock, tenantSignature, witness] = paragraphs(generate(PARTIES_XML)).map(text);

    expect(landlordBlock).toContain("Name: Chukwuma Nwosu");
    expect(landlordBlock).toContain("Phone Number: 08031234567");
    expect(tenantBlock).toContain("Name: Adaeze Okafor");
    expect(tenantBlock).toContain("Address (current): 5 Douglas Road");
    expect(tenantBlock).toContain("Phone Number: 08030000000");
    expect(tenantBlock).toContain("NIN: 12345678901");
    expect(tenantBlock).toContain(" Tenant ID: tenant-1");
    expect(tenantBlock).not.toContain("Chukwuma");
    // Signature block: the tenant's name, signature and date left for signing.
    expect(tenantSignature).toContain("Name: Adaeze Okafor");
    expect(tenantSignature).toContain("Signature: ___");
    expect(tenantSignature).toContain("Date: ___");
    // RentSafe holds no witness details.
    expect(witness).toBe("WITNESS 1|Name: ______________________|Signature: ___________________");
  });

  test("keeps the blank line when a detail isn't on record", () => {
    // The landlord's NIN isn't stored.
    const [landlordBlock] = paragraphs(generate(PARTIES_XML)).map(text);
    expect(landlordBlock).toContain("NIN: _______");
  });

  test("escapes XML in names and addresses", () => {
    const xml = generate(PARTIES_XML, { landlordOverrides: { name: "Obi & Sons <Ltd>" } });
    expect(xml).toContain("Name: Obi &amp; Sons &lt;Ltd&gt;");
  });
});

describe("agreement amounts", () => {
  test("monthly: annual rent, its words, then the monthly instalment", () => {
    const xml = text(paragraphs(generate(RENT_XML, { leaseOverrides: { paymentFrequency: "Monthly" } }))[0]);
    expect(xml).toBe(
      "₦850,000| (Eight Hundred Fifty Thousand Naira Only), payable in equal monthly instalments of |₦70,833.33| per month.",
    );
  });

  test("bi-annual: the instalment is half the annual rent", () => {
    const xml = generate(RENT_XML, { leaseOverrides: { paymentFrequency: "Biannually" } });
    expect(xml).toContain("₦425,000");
  });
});
