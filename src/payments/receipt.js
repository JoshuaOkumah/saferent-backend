// A rent receipt as a small, text-only PDF (A4, Helvetica). Written by hand
// so payments need no PDF library. Helvetica has no naira sign, so amounts
// read "NGN 70,983.33".

const { koboToMajor } = require("./money");

const ngn = (kobo) => {
  const [naira, rest] = koboToMajor(kobo).split(".");
  return `NGN ${Number(naira).toLocaleString("en-NG")}.${rest}`;
};

const date = (d) =>
  d ? new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Africa/Lagos" }) : "-";

// PDF strings: escape backslashes and parentheses; keep to printable ASCII.
const pdfText = (s) =>
  String(s ?? "")
    .replace(/[^\x20-\x7E]/g, "?")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");

/** The receipt's lines: [text, size, bold?]. */
const receiptLines = ({ payment, tenantName, landlordName, place, leaseNumber }) => {
  const a = payment.amounts;
  const lines = [
    ["RentSafe rent receipt", 20, true],
    ["", 10],
    [`Receipt for payment ${payment.reference}`, 11, true],
    [`Status: ${payment.status.replace("_", " ")}`, 11],
    [`Paid on: ${date(payment.paidAt)}`, 11],
    [`Rent period due: ${date(payment.period)}`, 11],
    [`Lease: ${leaseNumber || "-"}`, 11],
    [`Property: ${place || "-"}`, 11],
    [`Tenant: ${tenantName || "-"}`, 11],
    [`Landlord: ${landlordName || "-"}`, 11],
    [`Payment method: ${payment.method === "bank_transfer" ? "Bank transfer" : payment.method === "card" ? "Card" : "-"}`, 11],
    [`Bachs charge: ${payment.bachsChargeId || "-"}`, 11],
    ["", 10],
    ["Amounts", 13, true],
    [`Rent instalment: ${ngn(a.instalment)}`, 11],
    [`RentSafe service fee: ${ngn(a.tenantFee)}`, 11],
    [`Total paid by the tenant: ${ngn(a.total)}`, 11, true],
    ["", 10],
    [`RentSafe commission (5% of the rent): ${ngn(a.commission)}`, 11],
  ];
  for (const r of payment.recoveries || []) lines.push([`Recovered: ${r.description}: ${ngn(r.amount)}`, 11]);
  lines.push([`Paid to the landlord: ${ngn(a.landlordShare)}`, 11, true]);
  lines.push(["", 10]);
  lines.push(["This receipt was issued by RentSafe. Rent is paid through RentSafe into the landlord's verified payout account.", 9]);
  return lines;
};

/** Build a PDF document from lines of text. Returns a Buffer. */
const buildPdf = (lines) => {
  let y = 800;
  const ops = ["BT"];
  for (const [text, size, bold] of lines) {
    y -= Math.round(size * 1.6);
    ops.push(`/${bold ? "F2" : "F1"} ${size} Tf 1 0 0 1 56 ${y} Tm (${pdfText(text)}) Tj`);
  }
  ops.push("ET");
  const content = ops.join("\n");

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((obj, i) => {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) body += `${String(off).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
};

const buildReceiptPdf = (details) => buildPdf(receiptLines(details));

module.exports = { buildReceiptPdf, receiptLines };
