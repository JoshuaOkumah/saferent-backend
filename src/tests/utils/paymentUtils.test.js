const crypto = require("crypto");
const generateTransactionReference = require("../../../src/utils/generateTransactionReference");
const bachsService = require("../../../src/services/bachsService");

const SECRET = process.env.BACHS_WEBHOOK_SECRET || "test_webhook_secret";

const sign = (timestamp, rawBody) =>
  crypto
    .createHmac("sha256", SECRET)
    .update(`${timestamp}.`, "utf8")
    .update(rawBody)
    .digest("hex");

describe("generateTransactionReference", () => {
  test("matches RS-YYYYMMDD-XXXXXX format", () => {
    const ref = generateTransactionReference();
    expect(ref).toMatch(/^RS-\d{8}-[A-F0-9]{6}$/);
  });

  test("generates unique references", () => {
    const refs = new Set(
      Array.from({ length: 200 }, () => generateTransactionReference()),
    );
    expect(refs.size).toBe(200);
  });

  test("includes today's date", () => {
    const ref = generateTransactionReference();
    const today = new Date();
    const datePart = [
      today.getFullYear(),
      String(today.getMonth() + 1).padStart(2, "0"),
      String(today.getDate()).padStart(2, "0"),
    ].join("");
    expect(ref).toContain(datePart);
  });

  test("stays within Bachs' 128-char reference limit", () => {
    expect(generateTransactionReference().length).toBeLessThanOrEqual(128);
  });
});

describe("bachsService.toBachsAmount — decimal string, major units", () => {
  test.each([
    [500000, "500000.00"],
    [75000, "75000.00"],
    [100.5, "100.50"],
    [0.01, "0.01"],
    ["75000", "75000.00"],
  ])("%s → %s", (input, expected) => {
    expect(bachsService.toBachsAmount(input)).toBe(expected);
  });

  test("never returns a number (Bachs rejects numeric amounts)", () => {
    expect(typeof bachsService.toBachsAmount(1000)).toBe("string");
  });

  test("rejects amounts with more than 2 decimal places", () => {
    expect(() => bachsService.toBachsAmount(100.999)).toThrow(
      /2 decimal places/,
    );
  });

  test("rejects negative amounts", () => {
    expect(() => bachsService.toBachsAmount(-1)).toThrow(/Invalid payment amount/);
  });

  test("rejects NaN / Infinity / non-numeric", () => {
    expect(() => bachsService.toBachsAmount(NaN)).toThrow();
    expect(() => bachsService.toBachsAmount(Infinity)).toThrow();
    expect(() => bachsService.toBachsAmount(undefined)).toThrow();
    expect(() => bachsService.toBachsAmount(null)).toThrow();
  });
});

describe("bachsService.amountsEqual — 100x-slip protection", () => {
  test("equal values compare true", () => {
    expect(bachsService.amountsEqual("75000.00", 75000)).toBe(true);
    expect(bachsService.amountsEqual(500000, "500000.00")).toBe(true);
  });

  test("75000 vs 7500000 (kobo mix-up) compare false", () => {
    expect(bachsService.amountsEqual(75000, 7500000)).toBe(false);
  });

  test("unparseable values never compare equal", () => {
    expect(bachsService.amountsEqual("abc", "abc")).toBe(false);
    expect(bachsService.amountsEqual(undefined, undefined)).toBe(false);
  });
});

describe("bachsService.mapChargeStatus — documented charge statuses", () => {
  test.each([
    ["created", "processing"],
    ["processing", "processing"],
    ["underpaid", "processing"],
    ["succeeded", "paid"],
    ["accepted", "paid"],
    ["overpaid", "paid"],
    ["failed", "failed"],
    ["cancelled", "cancelled"],
    ["expired", "expired"],
    ["refunded", "refunded"],
    ["partially_refunded", "refunded"],
    ["auto_refunded", "refunded"],
  ])("%s → %s", (input, expected) => {
    expect(bachsService.mapChargeStatus(input)).toBe(expected);
  });

  test("webhook UPPERCASE values map identically", () => {
    expect(bachsService.mapChargeStatus("SUCCEEDED")).toBe("paid");
    expect(bachsService.mapChargeStatus("FAILED")).toBe("failed");
    expect(bachsService.mapChargeStatus("EXPIRED")).toBe("expired");
    expect(bachsService.mapChargeStatus("UNDERPAID")).toBe("processing");
  });

  test("unknown status returns null (never invents a mapping)", () => {
    expect(bachsService.mapChargeStatus("NONSENSE")).toBeNull();
    expect(bachsService.mapChargeStatus("")).toBeNull();
    expect(bachsService.mapChargeStatus(null)).toBeNull();
  });
});

describe("bachsService.verifyWebhookSignature — documented scheme", () => {
  const now = Math.floor(Date.now() / 1000);
  const body = Buffer.from(JSON.stringify({ id: "evt_1", type: "collection.succeeded" }));

  test("V1: valid HMAC-SHA256 hex over {timestamp}.{raw_body}", () => {
    const result = bachsService.verifyWebhookSignature(body, {
      "x-bachs-timestamp": String(now),
      "x-bachs-signature": sign(now, body),
    });
    expect(result).toEqual({ ok: true });
  });

  test("V2: t=...,v1=... accepted", () => {
    const result = bachsService.verifyWebhookSignature(body, {
      "x-bachs-signature-v2": `t=${now},v1=${sign(now, body)}`,
    });
    expect(result).toEqual({ ok: true });
  });

  test("V2 with rotated secrets: any matching v1 passes", () => {
    const good = sign(now, body);
    const result = bachsService.verifyWebhookSignature(body, {
      "x-bachs-signature-v2": `t=${now},v1=deadbeef,v1=${good}`,
    });
    expect(result).toEqual({ ok: true });
  });

  test("V2 preferred over V1 when both present", () => {
    const result = bachsService.verifyWebhookSignature(body, {
      "x-bachs-signature-v2": `t=${now},v1=${sign(now, body)}`,
      "x-bachs-timestamp": String(now),
      "x-bachs-signature": "not_the_real_signature",
    });
    expect(result).toEqual({ ok: true });
  });

  test("wrong signature rejected", () => {
    const result = bachsService.verifyWebhookSignature(body, {
      "x-bachs-timestamp": String(now),
      "x-bachs-signature": "0".repeat(64),
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("signature_mismatch");
  });

  test("signature computed over a different body rejected", () => {
    const other = Buffer.from(JSON.stringify({ id: "evt_2" }));
    const result = bachsService.verifyWebhookSignature(body, {
      "x-bachs-timestamp": String(now),
      "x-bachs-signature": sign(now, other),
    });
    expect(result.ok).toBe(false);
  });

  test("replay outside the 300s tolerance rejected", () => {
    const stale = now - 301;
    const result = bachsService.verifyWebhookSignature(body, {
      "x-bachs-timestamp": String(stale),
      "x-bachs-signature": sign(stale, body),
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("stale_timestamp");
  });

  test("future timestamp beyond tolerance rejected", () => {
    const future = now + 301;
    const result = bachsService.verifyWebhookSignature(body, {
      "x-bachs-timestamp": String(future),
      "x-bachs-signature": sign(future, body),
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("stale_timestamp");
  });

  test("timestamp within tolerance accepted", () => {
    const recent = now - 299;
    const result = bachsService.verifyWebhookSignature(body, {
      "x-bachs-timestamp": String(recent),
      "x-bachs-signature": sign(recent, body),
    });
    expect(result).toEqual({ ok: true });
  });

  test("missing headers rejected", () => {
    expect(bachsService.verifyWebhookSignature(body, {}).ok).toBe(false);
  });

  test("missing raw body rejected (JSON must not be pre-parsed)", () => {
    const result = bachsService.verifyWebhookSignature(undefined, {
      "x-bachs-timestamp": String(now),
      "x-bachs-signature": sign(now, body),
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("raw_body_missing");
  });
});
