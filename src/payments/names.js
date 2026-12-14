// Does the name a bank holds for an account match the landlord's name?
// Case, spacing, punctuation and word order are ignored; every word must
// appear on both sides (so a missing or extra middle name is a mismatch).

const words = (name) =>
  String(name || "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "") // accents
    .toUpperCase()
    .replace(/[^A-Z]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .sort();

const namesMatch = (bankName, landlordName) => {
  const a = words(bankName);
  const b = words(landlordName);
  return a.length > 0 && a.length === b.length && a.every((w, i) => w === b[i]);
};

module.exports = { namesMatch, words };
