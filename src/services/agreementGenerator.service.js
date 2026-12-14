const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");
const { execFileSync } = require("child_process");
const AdmZip = require("adm-zip");
const cloudinary = require("../config/cloudinary");
const { numberToWords, toNairaWords } = require("../utils/numberToWords");
const { instalmentAmount } = require("../utils/rent");
const { sha256, formatDateLong, formatDateShort } = require("../utils/crypto");

// ─── Template paths — shipped with the RentSafe backend ──────────────────────
const TEMPLATES = {
  Monthly: path.join(__dirname, "../templates/monthly.docx"),
  Biannually: path.join(__dirname, "../templates/biannual.docx"),
  Annually: path.join(__dirname, "../templates/annual.docx"),
};

/**
 * Select the correct template based on payment frequency.
 * Monthly → monthly.docx
 * Biannually → biannual.docx
 * Annually → annual.docx
 * There is no quarterly template, so Quarterly isn't an allowed frequency.
 */
const selectTemplate = (paymentFrequency) => {
  if (paymentFrequency === "Monthly") return TEMPLATES.Monthly;
  if (paymentFrequency === "Biannually") return TEMPLATES.Biannually;
  if (paymentFrequency === "Annually") return TEMPLATES.Annually;
  return TEMPLATES.Annually; // safe default
};

/**
 * Determine agreement type label from payment frequency.
 */
const getAgreementType = (paymentFrequency) => {
  if (paymentFrequency === "Monthly") return "Monthly";
  if (paymentFrequency === "Biannually") return "Biannually";
  return "Annually";
};

/** Default ceiling on the tenant's minor repairs, when the lease sets none. */
const DEFAULT_MINOR_REPAIRS_LIMIT = 50000;

const naira = (amount) => `₦${amount.toLocaleString("en-NG")}`;

/** "seven (7) days", "one (1) day", the way the templates write periods. */
const dayCount = (n) => `${numberToWords(n).toLowerCase()} (${n}) day${n === 1 ? "" : "s"}`;

/** 1st, 2nd, 3rd, 4th … 21st, 22nd */
const ordinal = (n) => {
  const suffixes = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return `${n}${suffixes[(v - 20) % 10] || suffixes[v] || suffixes[0]}`;
};

/** The same day some months later, held to the last day of a shorter month. */
const addMonths = (date, months) => {
  const target = new Date(date.getFullYear(), date.getMonth() + months, 1);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  target.setDate(Math.min(date.getDate(), lastDay));
  return target;
};

/**
 * The first monthly due date on or after the start: the rentDueDay of the
 * start month, or of the next month if that day has passed. Compared by
 * calendar day, so a start stored at UTC midnight never shifts it.
 */
const firstDueDate = (startDate, rentDueDay) => {
  const month = rentDueDay >= startDate.getDate() ? startDate.getMonth() : startDate.getMonth() + 1;
  return new Date(startDate.getFullYear(), month, rentDueDay);
};

/**
 * The property's state as the agreement names it. Values may be stored with
 * or without " State"; the FCT is a territory, not a state.
 */
const stateFor = (state) => {
  const name = String(state || "").trim().replace(/\s+State$/i, "");
  if (/^(fct|federal capital territory|abuja)$/i.test(name)) {
    return { name: "Federal Capital Territory", isTerritory: true };
  }
  return { name, isTerritory: false };
};

/**
 * Build the complete placeholder map from lease + related data.
 * Every blank in the templates is represented here.
 */
const buildPlaceholders = ({
  lease,
  landlord,
  tenant,
  property,
  unit,
  agreementReference,
}) => {
  const startDate = new Date(lease.startDate);
  const endDate = new Date(lease.endDate);

  // rentAmount is the annual rent; this is what's paid each period
  // (÷12 monthly, ÷2 bi-annually), the same amount payments charge.
  const monthlyAmount = instalmentAmount(lease);

  // Bi-annual instalment dates: the start, and six months after it
  const firstInstalment = formatDateShort(startDate);
  const secondInstalment = formatDateShort(addMonths(startDate, 6));

  const bank = landlord.bankAccount || {};
  const state = stateFor(property.state);

  return {
    // Agreement meta
    "{{agreementReference}}": agreementReference,
    "{{agreementDate}}": formatDateLong(new Date()),
    "{{agreementDateDay}}": startDate.getDate().toString(),
    "{{agreementDateMonth}}": startDate.toLocaleString("en-NG", {
      month: "long",
    }),
    "{{agreementDateYear}}": startDate.getFullYear().toString().slice(-2),

    // Landlord
    "{{landlordName}}": landlord.name || "",
    "{{landlordAddress}}": landlord.address || "",
    "{{landlordPhone}}": landlord.phone || "",
    "{{landlordNIN}}": "", // not stored — left intentionally blank
    "{{rentSafeLandlordId}}": landlord._id.toString(),

    // Tenant
    "{{tenantName}}": `${tenant.firstName} ${tenant.lastName}`,
    "{{tenantAddress}}": tenant.workAddress || "",
    "{{tenantPhone}}": tenant.phone || "",
    "{{tenantNIN}}": tenant.governmentIdNumber || "",
    "{{rentSafeTenantId}}": tenant._id.toString(),

    // Property
    "{{propertyName}}": property.name || "",
    "{{propertyAddress}}": `${property.address}, ${property.city}, ${property.state}`,
    "{{rentSafePropertyId}}": property._id.toString(),

    // Unit
    "{{unitNumber}}": unit.unitNumber || "",
    "{{unitDescription}}": [unit.unitNumber, unit.unitType].filter(Boolean).join(", "),

    // The landlord's account, where rent is paid
    "{{bankName}}": bank.bankName || "",
    "{{accountNumber}}": bank.accountNumber || "",
    "{{accountName}}": bank.accountName || "",

    // Lease dates
    "{{startDate}}": formatDateShort(startDate),
    "{{startDateLong}}": formatDateLong(startDate),
    "{{startDateDay}}": startDate.getDate().toString(),
    "{{startDateMonth}}": startDate.toLocaleString("en-NG", { month: "long" }),
    "{{startDateYear}}": startDate.getFullYear().toString().slice(-2),
    "{{startDateFullYear}}": startDate.getFullYear().toString(),
    "{{endDate}}": formatDateShort(endDate),
    "{{endDateLong}}": formatDateLong(endDate),
    "{{endDateDay}}": endDate.getDate().toString(),
    "{{endDateMonth}}": endDate.toLocaleString("en-NG", { month: "long" }),
    "{{endDateYear}}": endDate.getFullYear().toString().slice(-2),
    "{{endDateFullYear}}": endDate.getFullYear().toString(),

    // Financial
    "{{rentAmount}}": `₦${lease.rentAmount.toLocaleString("en-NG")}`,
    "{{rentAmountInWords}}": toNairaWords(lease.rentAmount),
    "{{monthlyAmount}}": `₦${monthlyAmount.toLocaleString("en-NG")}`,
    "{{monthlyAmountInWords}}": toNairaWords(monthlyAmount),
    "{{securityDeposit}}": lease.securityDeposit
      ? `₦${lease.securityDeposit.toLocaleString("en-NG")}`
      : "N/A",
    "{{serviceCharge}}": lease.serviceCharge
      ? `₦${lease.serviceCharge.toLocaleString("en-NG")}`
      : "N/A",
    "{{rentDueDay}}": lease.rentDueDay.toString(),
    "{{rentDueDayOrdinal}}": ordinal(lease.rentDueDay),
    "{{firstRentDueDate}}": formatDateShort(firstDueDate(startDate, lease.rentDueDay)),
    "{{minorRepairsLimit}}": naira(lease.minorRepairsLimit ?? DEFAULT_MINOR_REPAIRS_LIMIT),
    "{{gracePeriodDays}}": lease.gracePeriod.toString(),
    "{{gracePeriodInWords}}": dayCount(lease.gracePeriod),
    "{{noticePeriodDays}}": lease.noticePeriod.toString(),

    // Bi-annual specific
    "{{firstInstalmentDate}}": firstInstalment,
    "{{secondInstalmentDate}}": secondInstalment,
    "{{instalmentAmount}}": `₦${monthlyAmount.toLocaleString("en-NG")}`,
    "{{instalmentAmountInWords}}": toNairaWords(monthlyAmount),

    // State (extracted from property)
    "{{state}}": property.state || "",
    "{{stateName}}": state.name,
    "{{stateIsTerritory}}": state.isTerritory,

    // Signature placeholders (filled at signing time, left blank in initial generation)
    "{{landlordSignatureId}}": "",
    "{{tenantSignatureId}}": "",
    "{{landlordSignedDate}}": "",
    "{{tenantSignedDate}}": "",
    "{{generatedDate}}": new Date().toLocaleString("en-NG", {
      dateStyle: "long",
      timeStyle: "short",
    }),
  };
};

/**
 * Read the docx XML, apply all placeholder replacements, return modified XML.
 * Handles the case where Word splits placeholder text across multiple <w:t> elements.
 */
const applyPlaceholders = (xml, placeholders) => {
  // First pass: replace {{placeholder}} style markers
  let result = xml;
  for (const [placeholder, value] of Object.entries(placeholders)) {
    // Escape regex special chars in placeholder
    const escaped = placeholder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    result = result.replace(new RegExp(escaped, "g"), value);
  }

  // Second pass: replace the original document blanks
  // These are the ___ style blanks from the original templates.
  // Years come from the lease's own dates, never from today. The commencement
  // and expiry blanks run first: the general agreement-date pattern below
  // would otherwise match inside them and fill both with the start date.
  result = result
    // Commencement date blanks in body
    .replace(
      /shall commence on the ___ day of ________ 20__/g,
      `shall commence on the ${placeholders["{{startDateDay}}"]} day of ${placeholders["{{startDateMonth}}"]} ${placeholders["{{startDateFullYear}}"]}`,
    )
    .replace(
      /shall expire on the ___ day of ________ 20__/g,
      `shall expire on the ${placeholders["{{endDateDay}}"]} day of ${placeholders["{{endDateMonth}}"]} ${placeholders["{{endDateFullYear}}"]}`,
    )
    // Agreement date blanks ("made on the ___ day of ________ 20__"): dated
    // from the lease start, like the agreementDate* placeholders.
    .replace(
      /the ___ day of ________ 20__/g,
      `the ${placeholders["{{agreementDateDay}}"]} day of ${placeholders["{{agreementDateMonth}}"]} ${placeholders["{{startDateFullYear}}"]}`,
    );

  // Replace landlord fields (______ style blanks in sequence)
  result = applySequentialBlanks(result, placeholders);

  return result;
};

const escapeXml = (value) =>
  String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

/**
 * Fill "Label: ______". An empty value keeps the blank line, so a missing
 * detail can still be written in rather than vanishing.
 *
 * The blank may share the label's run ("Name: ____") or start the next one
 * ("Property Address:" | " ____"), and "RentSafe" may be a run of its own.
 * Only tags and spaces may sit between label and blank, so a label with no
 * blank of its own never takes the next field's.
 */
const fillField = (xml, label, value) => {
  if (!value) return xml;
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return xml.replace(
    new RegExp(`(<w:t[^>]*>\\s*(?:RentSafe )?${escaped}:)((?:\\s|<[^>]+>)*)_{3,}`),
    (_, labelText, between) => `${labelText}${between}${escapeXml(value)}`,
  );
};

/**
 * Fill the state wherever the template reads "the ____ State Tenancy Law" or
 * "tenancy laws of ____ State", and name the property's own state in the
 * mediation clause, which the templates write for Lagos.
 */
const applyState = (xml, placeholders) => {
  const name = placeholders["{{stateName}}"];
  if (!name) return xml;
  const territory = placeholders["{{stateIsTerritory}}"];
  const where = territory ? "the Federal Capital Territory" : `${name} State`;

  return xml
    .replace(/_{3,}((?:<[^>]+>)*\s?State\b)/g, (_, after) =>
      // "the Federal Capital Territory Tenancy Law", not "… Territory State …"
      territory ? `${escapeXml(name)}${after.replace(/\s?State\b/, "")}` : `${escapeXml(name)}${after}`,
    )
    .replace(
      /the Lagos State Real Estate Transaction Department \(or equivalent state body\)/g,
      name === "Lagos"
        ? "the Lagos State Real Estate Transaction Department"
        : `the body responsible for real estate transactions in ${escapeXml(where)}`,
    );
};

/** Due dates, the repairs limit and the landlord's account. */
const applyTerms = (xml, placeholders) => {
  let instalments = 0;
  const instalmentDates = [placeholders["{{firstInstalmentDate}}"], placeholders["{{secondInstalmentDate}}"]];
  let result = xml
    // Monthly 3.2
    .replace(
      /due on the ___ day of each calendar month, beginning on ________ 20__/g,
      `due on the ${placeholders["{{rentDueDayOrdinal}}"]} day of each calendar month, beginning on ${placeholders["{{firstRentDueDate}}"]}`,
    )
    // Bi-annual 3.2: the start date, then six months later
    .replace(/due on or before: ________ 20__/g, (match) => {
      const date = instalmentDates[instalments++];
      return date ? `due on or before: ${date}` : match;
    })
    // 3.5 grace period: monthly says five days, bi-annual seven, in words and
    // again in figures; both come from the lease.
    .replace(
      /grace period of (?:five \(5\)|seven \(7\)) days/g,
      () => `grace period of ${placeholders["{{gracePeriodInWords}}"]}`,
    )
    .replace(
      /Failure to pay within 7 days of the due date/g,
      () => `Failure to pay within ${placeholders["{{gracePeriodDays}}"]} day${placeholders["{{gracePeriodDays}}"] === "1" ? "" : "s"} of the due date`,
    )
    // 6.2
    .replace(
      /not exceeding ₦_{3,} in value/g,
      `not exceeding ${placeholders["{{minorRepairsLimit}}"]} in value`,
    );

  // Rent is paid into the landlord's own account. The templates describe a
  // RentSafe virtual account for the tenant, so clause 3.3 is reworded to match.
  if (placeholders["{{accountNumber}}"]) {
    result = result
      .replace(
        / to the Tenant(?:'|&apos;|’)s dedicated virtual account(?: number assigned by RentSafe)?:/g,
        " into the Landlord's account:",
      )
      .replace(/(<w:t[^>]*>)Virtual Account Number:/, "$1Account Number:");
  }
  result = fillField(result, "Account Number", placeholders["{{accountNumber}}"]);
  result = fillField(result, "Account Name", placeholders["{{accountName}}"]);
  // "Bank / Provider:" has no blank in the templates; the name follows the label.
  if (placeholders["{{bankName}}"]) {
    result = result.replace(
      /(<w:t[^>]*>)Bank \/ Provider:(<\/w:t>)/,
      (_, open, close) => `${open}Bank / Provider: ${escapeXml(placeholders["{{bankName}}"])}${close}`,
    );
  }
  return result;
};

/**
 * The party blocks (LANDLORD, TENANT, WITNESS 1/2) each repeat the same labels
 * ("Name:", "Phone Number:"), so they're filled per paragraph, keyed by the
 * block's heading, never by a document-wide pattern. Witness blocks stay blank:
 * RentSafe holds no witness details. Signatures, signing dates and signature
 * IDs are left for signing.
 */
const applyPartyBlocks = (xml, placeholders) => {
  const parties = {
    LANDLORD: {
      name: placeholders["{{landlordName}}"],
      address: ["Address", placeholders["{{landlordAddress}}"]],
      phone: placeholders["{{landlordPhone}}"],
      nin: placeholders["{{landlordNIN}}"],
      id: ["Landlord ID", placeholders["{{rentSafeLandlordId}}"]],
    },
    TENANT: {
      name: placeholders["{{tenantName}}"],
      address: ["Address (current)", placeholders["{{tenantAddress}}"]],
      phone: placeholders["{{tenantPhone}}"],
      nin: placeholders["{{tenantNIN}}"],
      id: ["Tenant ID", placeholders["{{rentSafeTenantId}}"]],
    },
  };

  return xml.replace(/<w:p[ >][\s\S]*?<\/w:p>/g, (para) => {
    const heading = (para.match(/<w:t[^>]*>([^<]*)<\/w:t>/) || [])[1];
    const party = parties[heading && heading.trim()];
    if (!party) return para;

    let out = fillField(para, "Name", party.name);
    out = fillField(out, party.address[0], party.address[1]);
    out = fillField(out, "Phone Number", party.phone);
    out = fillField(out, "NIN", party.nin);
    // "RentSafe" and " Landlord ID: ___" can sit in separate runs.
    out = fillField(out, party.id[0], party.id[1]);
    return out;
  });
};

/**
 * Replace sequential blank fields (______) using structured search.
 * More reliable than positional replacement — matches the XML run containing the blank.
 */
const applySequentialBlanks = (xml, placeholders) => {
  // Map of text patterns to their replacement values
  const textReplacements = [
    // These match the exact text content in <w:t> elements
    {
      pattern: /RS-AGR-_{10,}/g,
      replacement: `${placeholders["{{agreementReference}}"]}`,
    },
    {
      pattern: /Generated: _{10,}/g,
      replacement: `Generated: ${placeholders["{{generatedDate}}"]}`,
    },
    {
      pattern: /RentSafe Agreement Reference: RS-AGR-_{10,}/g,
      replacement: `RentSafe Agreement Reference: ${placeholders["{{agreementReference}}"]}`,
    },
  ];

  let result = applyPartyBlocks(xml, placeholders);
  // The premises. Label and blank sit in separate runs in every template.
  result = fillField(result, "Property Address", placeholders["{{propertyAddress}}"]);
  result = fillField(result, "Unit Number / Description", placeholders["{{unitDescription}}"]);
  result = fillField(result, "Property ID", placeholders["{{rentSafePropertyId}}"]);
  result = applyState(result, placeholders);
  result = applyTerms(result, placeholders);
  for (const { pattern, replacement } of textReplacements) {
    result = result.replace(pattern, replacement);
  }

  // ₦ amount blanks: the first is the annual rent; any after it (monthly and
  // bi-annual templates) are the instalment.
  let amountBlanks = 0;
  result = result
    .replace(/₦_{10,}/g, () =>
      amountBlanks++ === 0
        ? placeholders["{{rentAmount}}"]
        : placeholders["{{instalmentAmount}}"],
    )
    .replace(
      /\(in words: _{10,} Naira only\)/g,
      `(in words: ${placeholders["{{rentAmountInWords}}"]})`,
    )
    // Monthly and bi-annual templates: "(_______________ Naira only)"
    .replace(
      /\(_{10,} Naira only\)/g,
      `(${placeholders["{{rentAmountInWords}}"]})`,
    );

  return result;
};

/**
 * A copy of a .docx (as a Buffer) with its placeholders filled in
 * word/document.xml. Everything else in the archive is left as it was.
 */
const fillDocx = (templateBuffer, placeholders) => {
  const zip = new AdmZip(templateBuffer, { noSort: true });
  const entry = zip.getEntry("word/document.xml");
  if (!entry) throw new Error("Agreement template has no word/document.xml");
  const xml = applyPlaceholders(entry.getData().toString("utf8"), placeholders);
  zip.updateFile(entry, Buffer.from(xml, "utf8"));
  return zip.toBuffer();
};

// Where LibreOffice installs on Windows, which puts no command on the PATH.
const WINDOWS_SOFFICE = [
  "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
  "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe",
];

/**
 * The LibreOffice executable: LIBREOFFICE_PATH if set, else a standard
 * Windows install, else `libreoffice` from the PATH (Linux, macOS, Docker).
 */
const libreOfficeCommand = ({
  env = process.env,
  platform = process.platform,
  exists = fs.existsSync,
} = {}) => {
  if (env.LIBREOFFICE_PATH) return env.LIBREOFFICE_PATH;
  if (platform === "win32") {
    const found = WINDOWS_SOFFICE.find((p) => exists(p));
    if (found) return found;
  }
  return "libreoffice";
};

/**
 * Render the agreement PDF locally, without uploading it:
 * 1. Fill the template's word/document.xml in memory (fillDocx)
 * 2. Convert the filled .docx to PDF via LibreOffice (libreOfficeCommand)
 * 3. Hash the PDF
 * Returns { buffer, documentHash, pdfChecksum, generatedAt, agreementType }.
 * Onboarding renders before its transaction and uploads after it commits.
 */
const renderAgreementPDF = async ({
  lease,
  landlord,
  tenant,
  property,
  unit,
  agreementReference,
}) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rentsafe-"));

  try {
    // ── 1. Fill the template's document.xml, in memory ────────────────────
    // No unzip/zip commands: Windows has neither. Every other part of the
    // .docx is kept byte for byte.
    const placeholders = buildPlaceholders({
      lease,
      landlord,
      tenant,
      property,
      unit,
      agreementReference,
    });
    const filledDocxPath = path.join(tmpDir, "filled.docx");
    fs.writeFileSync(
      filledDocxPath,
      fillDocx(fs.readFileSync(selectTemplate(lease.paymentFrequency)), placeholders),
    );

    // ── 2. Convert to PDF via LibreOffice ─────────────────────────────────
    execFileSync(
      libreOfficeCommand(),
      ["--headless", "--convert-to", "pdf", "--outdir", tmpDir, filledDocxPath],
      { stdio: "pipe", timeout: 30000 },
    );

    const pdfPath = path.join(tmpDir, "filled.pdf");
    if (!fs.existsSync(pdfPath)) {
      throw new Error(
        "LibreOffice PDF conversion failed — output file not found",
      );
    }

    // ── 3. Hash the PDF ───────────────────────────────────────────────────
    const buffer = fs.readFileSync(pdfPath);
    const documentHash = sha256(buffer);
    const pdfChecksum = crypto.createHash("md5").update(buffer).digest("hex");

    return {
      buffer,
      documentHash,
      pdfChecksum,
      generatedAt: new Date(),
      agreementType: getAgreementType(lease.paymentFrequency),
    };
  } finally {
    // ── 4. Always clean up temp files ─────────────────────────────────────
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Non-fatal
    }
  }
};

/**
 * Upload a rendered agreement PDF to Cloudinary.
 * Returns the `cloudinary` metadata stored on the agreement version.
 */
const uploadAgreementPDF = async (
  buffer,
  { agreementReference, paymentFrequency },
) => {
  const result = await new Promise((resolve, reject) => {
    cloudinary.uploader
      .upload_stream(
        {
          resource_type: "raw",
          folder: "rentsafe/agreements",
          public_id: `${agreementReference}-v${Date.now()}`,
          format: "pdf",
          tags: ["agreement", String(paymentFrequency).toLowerCase()],
        },
        (err, res) => {
          if (err) return reject(err);
          resolve(res);
        },
      )
      .end(buffer);
  });

  return {
    publicId: result.public_id,
    secureUrl: result.secure_url,
    resourceType: result.resource_type,
    format: result.format,
    bytes: result.bytes,
  };
};

/**
 * Render and upload in one step (lease creation, regeneration).
 * Same return shape as before the split: { cloudinary, documentHash,
 * pdfChecksum, generatedAt, agreementType }.
 */
const generateAgreementPDF = async (args) => {
  const { buffer, ...rendered } = await renderAgreementPDF(args);
  const cloudinaryMeta = await uploadAgreementPDF(buffer, {
    agreementReference: args.agreementReference,
    paymentFrequency: args.lease.paymentFrequency,
  });
  return { cloudinary: cloudinaryMeta, ...rendered };
};

module.exports = {
  generateAgreementPDF,
  renderAgreementPDF,
  uploadAgreementPDF,
  // Exported for tests.
  buildPlaceholders,
  fillDocx,
  libreOfficeCommand,
  applyPlaceholders,
  getAgreementType,
  selectTemplate,
};
