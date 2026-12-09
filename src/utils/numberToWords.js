/**
 * Converts a number to Nigerian Naira words, in the usual Nigerian legal
 * (British) form: "and" after a hundred, and before a last part under a
 * hundred that follows a larger one.
 * e.g. 850000 → "Eight Hundred and Fifty Thousand"
 *      1000050 → "One Million and Fifty"
 */
const ones = [
  "",
  "One",
  "Two",
  "Three",
  "Four",
  "Five",
  "Six",
  "Seven",
  "Eight",
  "Nine",
  "Ten",
  "Eleven",
  "Twelve",
  "Thirteen",
  "Fourteen",
  "Fifteen",
  "Sixteen",
  "Seventeen",
  "Eighteen",
  "Nineteen",
];
const tens = [
  "",
  "",
  "Twenty",
  "Thirty",
  "Forty",
  "Fifty",
  "Sixty",
  "Seventy",
  "Eighty",
  "Ninety",
];

const convertChunk = (n) => {
  if (n === 0) return "";
  if (n < 20) return ones[n];
  if (n < 100)
    return tens[Math.floor(n / 10)] + (n % 10 ? " " + ones[n % 10] : "");
  return (
    ones[Math.floor(n / 100)] +
    " Hundred" +
    (n % 100 ? " and " + convertChunk(n % 100) : "")
  );
};

const numberToWords = (num) => {
  if (num === 0) return "Zero";
  if (num < 0) return "Negative " + numberToWords(-num);

  let result = "";
  const billion = Math.floor(num / 1_000_000_000);
  const million = Math.floor((num % 1_000_000_000) / 1_000_000);
  const thousand = Math.floor((num % 1_000_000) / 1_000);
  const remainder = num % 1_000;

  if (billion) result += convertChunk(billion) + " Billion ";
  if (million) result += convertChunk(million) + " Million ";
  if (thousand) result += convertChunk(thousand) + " Thousand ";
  // "One Thousand and Fifty": a last part under a hundred after a larger one.
  if (remainder) result += (result && remainder < 100 ? "and " : "") + convertChunk(remainder);

  return result.trim();
};

/**
 * An amount as the agreement prints it, and as the lease API exposes it:
 * 850000 → "Eight Hundred and Fifty Thousand Naira Only".
 */
const toNairaWords = (amount) => {
  const naira = Math.floor(amount);
  const kobo = Math.round((amount - naira) * 100);
  let result = numberToWords(naira) + " Naira";
  if (kobo > 0) result += " and " + numberToWords(kobo) + " Kobo";
  result += " Only";
  return result;
};

module.exports = { numberToWords, toNairaWords };
