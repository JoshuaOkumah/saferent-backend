const path = require("path");
const AdmZip = require("adm-zip");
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
      "₦850,000| (Eight Hundred and Fifty Thousand Naira Only), payable in equal monthly instalments of |₦70,833.33| per month.",
    );
  });

  test("bi-annual: the instalment is half the annual rent", () => {
    const xml = generate(RENT_XML, { leaseOverrides: { paymentFrequency: "Biannually" } });
    expect(xml).toContain("₦425,000");
  });
});

// ─── Premises, state, terms and the landlord's account ──────────────────────

const runs = (...texts) =>
  `<w:p>${texts.map((t) => `<w:r><w:t xml:space="preserve">${t}</w:t></w:r>`).join("")}</w:p>`;
const plain = (xml) => paragraphs(xml).map((p) => text(p).replace(/\|/g, ""));

const TERMS_XML = [
  runs("Property Address:", " __________________________________________________"),
  runs("Unit Number / Description:", " ___________________________________________"),
  runs("RentSafe", " Property ID:", " _______________________________________________"),
  runs("3.2 Monthly rent shall be due on the ___ day of each calendar month, beginning on ________ 20__."),
  runs("3.2 ", "First Instalment", " is due on or before: ________ 20__", "Second Instalment", " is due on or before: ________ 20__"),
  runs("3.3 ", "All payments shall be made exclusively through the ", "RentSafe", " platform", ", which pays them into the Landlord's verified payout account."),
  runs("3.4 A seven (7) day advance reminder and a three (3) day final reminder shall be automatically issued by RentSafe before each monthly payment falls due."),
  runs("4.4 Such conduct is a criminal offence under the ", "__________", " State Tenancy Law."),
  runs("6.2 The Tenant is responsible for minor internal repairs and maintenance not exceeding ₦________ in value."),
  runs("Stage 2 — Mediation:", " either party may refer the matter to the Lagos State Real Estate Transaction Department (or equivalent state body) for mediation."),
  runs("10.3 the applicable tenancy laws of ________ State."),
  // 3.5 as the monthly and bi-annual templates split it: the period is bold.
  runs("3.5 Payment must be received on or before the due date. A ", "grace period of five (5) days", " applies."),
  runs("3.5 A ", "grace period of seven (7) days", " applies to each instalment due date. Failure to pay within 7 days of the due date shall constitute a late payment. Failure to pay within 21 days shall constitute a breach of Agreement."),
].join("");

const fillTerms = ({ leaseOverrides = {}, propertyOverrides = {}, bankAccount } = {}) =>
  plain(
    applyPlaceholders(
      TERMS_XML,
      buildPlaceholders({
        lease: { ...lease(new Date(2027, 0, 1), new Date(2027, 11, 31)), rentDueDay: 5, ...leaseOverrides },
        landlord: {
          ...landlord,
          bankAccount:
            bankAccount === undefined
              ? { bankName: "Zenith Bank", accountNumber: "2012345678", accountName: "Chukwuma Nwosu" }
              : bankAccount,
        },
        tenant,
        property: { ...property, ...propertyOverrides },
        unit: { unitNumber: "Flat 3B", unitType: "2 Bedroom" },
        agreementReference: "RS-AGR-TEST",
      }),
    ),
  );

describe("agreement premises, state and terms", () => {
  test("fills the premises when label and blank sit in separate runs", () => {
    const [address, unitLine, propertyId] = fillTerms();
    expect(address).toBe("Property Address: 14 Umuchima Road, Owerri, Imo");
    expect(unitLine).toBe("Unit Number / Description: Flat 3B, 2 Bedroom");
    expect(propertyId).toBe("RentSafe Property ID: property-1");
  });

  test("monthly: the due day and the first due date on or after the start", () => {
    expect(fillTerms()[3]).toBe(
      "3.2 Monthly rent shall be due on the 5th day of each calendar month, beginning on 5th January 2027.",
    );
    // Starting after the due day: the first due date is next month's.
    const later = fillTerms({ leaseOverrides: { startDate: new Date(2027, 0, 10) } })[3];
    expect(later).toContain("beginning on 5th February 2027");
    // A start stored at UTC midnight on the due day itself is still that day.
    const utc = fillTerms({ leaseOverrides: { startDate: new Date("2027-01-05"), rentDueDay: 5 } })[3];
    expect(utc).toContain("beginning on 5th January 2027");
  });

  test("bi-annual: the start date, then six months later, held to month end", () => {
    expect(fillTerms()[4]).toBe(
      "3.2 First Instalment is due on or before: 1st January 2027Second Instalment is due on or before: 1st July 2027",
    );
    const endOfMonth = fillTerms({ leaseOverrides: { startDate: new Date(2027, 7, 31) } })[4];
    expect(endOfMonth).toContain("Second Instalment is due on or before: 29th February 2028");
  });

  test("clause 3.3: rent goes through RentSafe; no bank details are printed", () => {
    const lines = fillTerms();
    expect(lines[5]).toBe(
      "3.3 All payments shall be made exclusively through the RentSafe platform, which pays them into the Landlord's verified payout account.",
    );
    // The old profile bank fields are still stored, but never reach the agreement.
    const all = lines.join(" ");
    expect(all).not.toContain("2012345678");
    expect(all).not.toContain("Zenith");
  });

  test.each(["monthly", "biannual", "annual"])("the %s template's clause 3.3 names the payout account, not a bank account", (name) => {
    const xml = new AdmZip(path.join(__dirname, "../../templates", `${name}.docx`)).readAsText("word/document.xml");
    const lines = (xml.match(/<w:p[ >][\s\S]*?<\/w:p>/g) || []).map((p) =>
      (p.match(/<w:t[^>]*>[^<]*<\/w:t>/g) || []).map((t) => t.replace(/<[^>]+>/g, "")).join(""),
    );
    expect(lines).toContain(
      "3.3 All payments shall be made exclusively through the RentSafe platform, which pays them into the Landlord's verified payout account.",
    );
    expect(xml).not.toMatch(/virtual account|Account Number|Account Name|Bank \/ Provider/i);
  });

  test("names the property's state in the law, mediation and governing-law clauses", () => {
    const lines = fillTerms();
    expect(lines[7]).toContain("under the Imo State Tenancy Law.");
    expect(lines[9]).toContain("refer the matter to the body responsible for real estate transactions in Imo State for mediation.");
    expect(lines[9]).not.toContain("Lagos");
    expect(lines[10]).toBe("10.3 the applicable tenancy laws of Imo State.");
  });

  test("keeps the Lagos department for Lagos properties, and reads a stored 'Lagos State'", () => {
    const lines = fillTerms({ propertyOverrides: { state: "Lagos State" } });
    expect(lines[7]).toContain("under the Lagos State Tenancy Law.");
    expect(lines[9]).toContain("refer the matter to the Lagos State Real Estate Transaction Department for mediation.");
  });

  test("the FCT is a territory, not a state", () => {
    const lines = fillTerms({ propertyOverrides: { state: "FCT" } });
    expect(lines[7]).toContain("under the Federal Capital Territory Tenancy Law.");
    expect(lines[9]).toContain("real estate transactions in the Federal Capital Territory for mediation.");
    expect(lines[10]).toBe("10.3 the applicable tenancy laws of Federal Capital Territory.");
  });

  test("minor repairs: ₦50,000 by default, or the lease's own limit", () => {
    expect(fillTerms()[8]).toContain("not exceeding ₦50,000 in value");
    expect(fillTerms({ leaseOverrides: { minorRepairsLimit: 75000 } })[8]).toContain("not exceeding ₦75,000 in value");
  });

  test("grace period: the lease's own days, in words and figures, in both templates", () => {
    const [monthly, biannual] = fillTerms({ leaseOverrides: { gracePeriod: 10 } }).slice(11);
    expect(monthly).toBe("3.5 Payment must be received on or before the due date. A grace period of ten (10) days applies.");
    expect(biannual).toBe(
      "3.5 A grace period of ten (10) days applies to each instalment due date. Failure to pay within 10 days of the due date shall constitute a late payment. Failure to pay within 21 days shall constitute a breach of Agreement.",
    );
    const [oneDay, oneDayBiannual] = fillTerms({ leaseOverrides: { gracePeriod: 1 } }).slice(11);
    expect(oneDay).toContain("A grace period of one (1) day applies.");
    expect(oneDayBiannual).toContain("Failure to pay within 1 day of the due date");
  });

  test("leaves no blanks once the lease, property and account are complete", () => {
    expect(fillTerms().join("\n")).not.toMatch(/_{3}|20__/);
  });
});
