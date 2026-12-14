// Money in RentSafe's payments code is an integer number of kobo. Bachs takes
// and returns decimal strings in naira ("70983.33"); these convert at the
// boundary, exactly, without floating point.

const assertKobo = (kobo) => {
  if (!Number.isSafeInteger(kobo) || kobo < 0) {
    throw new TypeError(`Amount must be a non-negative whole number of kobo, got ${kobo}`);
  }
  return kobo;
};

/** 7098333 → "70983.33" */
const koboToMajor = (kobo) => {
  assertKobo(kobo);
  const naira = Math.floor(kobo / 100);
  const rest = kobo % 100;
  return `${naira}.${String(rest).padStart(2, "0")}`;
};

/**
 * "70983.33" → 7098333. Accepts a decimal string or a number with at most
 * two decimals. Returns null for anything else (never guesses).
 */
const majorToKobo = (value) => {
  if (value === null || value === undefined) return null;
  const text = typeof value === "number" ? (Number.isFinite(value) ? value.toFixed(2) : "") : String(value).trim();
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) return null;
  const kobo = Number(match[1]) * 100 + Number((match[2] || "0").padEnd(2, "0"));
  return Number.isSafeInteger(kobo) ? kobo : null;
};

/** A naira amount stored on a lease (e.g. 70833.33) → kobo, rounded to the kobo. */
const nairaToKobo = (naira) => {
  if (typeof naira !== "number" || !Number.isFinite(naira) || naira < 0) {
    throw new TypeError(`Invalid naira amount: ${naira}`);
  }
  return Math.round(naira * 100);
};

/** 7098333 → "₦70,983.33" */
const formatNaira = (kobo) => {
  assertKobo(kobo);
  const [naira, rest] = koboToMajor(kobo).split(".");
  return `₦${Number(naira).toLocaleString("en-NG")}.${rest}`;
};

module.exports = { assertKobo, koboToMajor, majorToKobo, nairaToKobo, formatNaira };
