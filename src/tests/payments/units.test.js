// Pure parts of payments, and the real Bachs provider over a mocked fetch.
// (No helpers/mocks.js here: this file exercises the provider itself.)

const crypto = require("crypto");
const { computeFees } = require("../../../src/payments/fees");
const { koboToMajor, majorToKobo, nairaToKobo, formatNaira } = require("../../../src/payments/money");
const { namesMatch } = require("../../../src/payments/names");
const { rentDueDates, isDueDate, parsePeriod } = require("../../../src/payments/schedule");
const { loadPaymentsConfig, resetPaymentsConfig } = require("../../../src/payments/config");
const provider = require("../../../src/payments/providers/bachs.provider");
const { canMove, TRANSITIONS } = require("../../../src/payments/payment.service");

const naira = (kobo) => kobo / 100;

// ─── Fees ─────────────────────────────────────────────────────────────────────

describe("fees", () => {
  test.each([
    // instalment, tenant pays, landlord receives (from the brief)
    [7083333, 7098333, 6729166], // ₦70,833.33 → ₦70,983.33 / ₦67,291.66
    [42500000, 42515000, 40375000], // ₦425,000 → ₦425,150 / ₦403,750
    [85000000, 85015000, 80750000], // ₦850,000 → ₦850,150 / ₦807,500
    [240000000, 240015000, 228000000], // ₦2,400,000 → ₦2,400,150 / ₦2,280,000
  ])("₦%s: tenant pays and landlord receives the brief's amounts", (instalment, total, landlordShare) => {
    const f = computeFees(instalment);
    expect(f.total).toBe(total);
    expect(f.landlordShare).toBe(landlordShare);
    expect(f.tenantFee).toBe(15000);
    // platform_fee = commission + ₦150, and the split adds up to what the tenant pays
    expect(f.platformFee).toBe(f.commission + 15000);
    expect(f.landlordShare + f.platformFee).toBe(f.total);
  });

  test("commission is 5% rounded to the nearest kobo", () => {
    expect(computeFees(7083333).commission).toBe(354167); // 354,166.65 → 354,167
    expect(computeFees(10).commission).toBe(1); // 0.5 → 1
    expect(computeFees(9).commission).toBe(0); // 0.45 → 0
    expect(naira(computeFees(7083333).platformFee)).toBe(3691.67);
  });

  test("recovering a debt raises platform_fee, never past half the landlord's share", () => {
    const base = computeFees(42500000);
    const some = computeFees(42500000, { owedKobo: 1000000 });
    expect(some.recovered).toBe(1000000);
    expect(some.platformFee).toBe(base.platformFee + 1000000);
    expect(some.landlordShare).toBe(base.landlordShare - 1000000);
    expect(some.total).toBe(base.total); // the tenant pays the same

    const capped = computeFees(42500000, { owedKobo: 999999999 });
    expect(capped.recovered).toBe(Math.floor(base.landlordShare / 2));
    expect(capped.landlordShare).toBe(base.landlordShare - capped.recovered);
    expect(capped.landlordShare + capped.platformFee).toBe(capped.total);
  });

  test("refuses anything but whole kobo", () => {
    expect(() => computeFees(70833.33)).toThrow();
    expect(() => computeFees(-1)).toThrow();
    expect(() => computeFees(0)).toThrow();
  });
});

describe("money", () => {
  test("kobo ↔ Bachs decimal strings, exactly", () => {
    expect(koboToMajor(7098333)).toBe("70983.33");
    expect(koboToMajor(5)).toBe("0.05");
    expect(majorToKobo("70983.33")).toBe(7098333);
    expect(majorToKobo("70983.3")).toBe(7098330);
    expect(majorToKobo("70983")).toBe(7098300);
    expect(majorToKobo(70983.33)).toBe(7098333);
    expect(nairaToKobo(70833.33)).toBe(7083333);
    expect(formatNaira(7098333)).toBe("₦70,983.33");
  });

  test.each(["70983.333", "-5", "1e5", "abc", "", "NaN"])("never guesses at %p", (bad) => {
    expect(majorToKobo(bad)).toBeNull();
  });
});

describe("names", () => {
  test.each([
    ["CHUKWUMA NWOSU", "Chukwuma Nwosu", true],
    ["NWOSU, CHUKWUMA", "Chukwuma Nwosu", true],
    ["Chukwuma  Nwosu.", "chukwuma nwosu", true],
    ["CHUKWUMA EMEKA NWOSU", "Chukwuma Nwosu", false], // extra middle name
    ["CHUKWUMA NWOSU", "Chukwuma Okafor", false],
    ["", "Chukwuma Nwosu", false],
    [null, "Chukwuma Nwosu", false],
  ])("%p vs %p → %p", (bank, landlord, expected) => {
    expect(namesMatch(bank, landlord)).toBe(expected);
  });
});

describe("rent due dates", () => {
  const lease = (paymentFrequency, extra = {}) => ({
    startDate: new Date("2027-01-01"),
    endDate: new Date("2027-12-31"),
    paymentFrequency,
    rentDueDay: 1,
    ...extra,
  });
  const keys = (l) => rentDueDates(l).map((d) => d.toISOString().slice(0, 10));

  test("monthly, biannual, annual", () => {
    expect(keys(lease("Monthly"))).toHaveLength(12);
    expect(keys(lease("Monthly", { rentDueDay: 5 }))[0]).toBe("2027-01-05");
    expect(keys(lease("Biannually"))).toEqual(["2027-01-01", "2027-07-01"]);
    expect(keys(lease("Annually"))).toEqual(["2027-01-01"]);
  });

  test("periods parse strictly and must be due dates", () => {
    expect(parsePeriod("2027-02-30")).toBeNull();
    expect(parsePeriod("2027-2-1")).toBeNull();
    expect(isDueDate(lease("Biannually"), parsePeriod("2027-07-01"))).toBe(true);
    expect(isDueDate(lease("Biannually"), parsePeriod("2027-04-01"))).toBe(false);
  });
});

describe("states", () => {
  test("never backwards", () => {
    expect(canMove("pending", "paid")).toBe(true);
    expect(canMove("paid", "paid_out")).toBe(true);
    expect(canMove("paid_out", "paid")).toBe(false);
    expect(canMove("paid", "pending")).toBe(false);
    expect(canMove("refunded", "paid")).toBe(false);
    expect(canMove("dispute_lost", "paid")).toBe(false);
    expect(TRANSITIONS.disputed).toEqual(expect.arrayContaining(["paid", "paid_out", "dispute_lost"]));
  });
});

// ─── Config ───────────────────────────────────────────────────────────────────

describe("payments config", () => {
  afterEach(resetPaymentsConfig);

  test("refuses BACHS_ENV=live outside production", () => {
    expect(() => loadPaymentsConfig({ BACHS_ENV: "live", NODE_ENV: "development", BACHS_SECRET_KEY: "sk_live_x" })).toThrow(
      /only allowed when NODE_ENV=production/,
    );
    expect(() => loadPaymentsConfig({ BACHS_ENV: "live", NODE_ENV: "test" })).toThrow();
  });

  test("refuses a key from the other environment, without echoing it", () => {
    let message = "";
    try {
      loadPaymentsConfig({ BACHS_ENV: "sandbox", BACHS_SECRET_KEY: "sk_live_supersecret" });
    } catch (err) {
      message = err.message;
    }
    expect(message).toMatch(/not a sandbox key/);
    expect(message).not.toContain("supersecret");
  });

  test("sandbox by default, cards off by default", () => {
    const config = loadPaymentsConfig({ BACHS_SECRET_KEY: "sk_sandbox_x" });
    expect(config.baseUrl).toBe("https://sandbox-api.bachs.io");
    expect(config.cardsEnabled).toBe(false);
    expect(loadPaymentsConfig({ PAYMENTS_CARDS_ENABLED: "true" }).cardsEnabled).toBe(true);
  });

  test("live only in production, with a live key", () => {
    const config = loadPaymentsConfig({ BACHS_ENV: "live", NODE_ENV: "production", BACHS_SECRET_KEY: "sk_live_x" });
    expect(config.baseUrl).toBe("https://api.bachs.io");
  });
});

// ─── Provider over a mocked fetch ─────────────────────────────────────────────

describe("Bachs provider", () => {
  let fetchMock;
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock;
  });
  afterEach(() => {
    delete global.fetch;
  });

  test("every connected account is created with fees and losses collected by the platform", async () => {
    fetchMock.mockResolvedValue(reply(200, { id: "acct_1" }));
    await provider.createLandlordAccount({
      landlordId: "L1",
      email: "l@x.ng",
      firstName: "Chukwuma",
      lastName: "Nwosu",
      displayName: "Chukwuma Nwosu",
    });
    await provider.createLandlordAccount({ landlordId: "L2", email: "m@x.ng", firstName: "Ada", lastName: "Eze", displayName: "Ada Eze" });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toBe("https://sandbox-api.bachs.io/v1/accounts");
      const body = JSON.parse(init.body);
      expect(body.responsibilities).toEqual({ fees: { collector: "platform" }, losses: { collector: "platform" } });
      expect(body).toMatchObject({
        country: "NG",
        entity_type: "individual",
        dashboard: "none",
        capabilities: { payouts: { requested: true } },
      });
      expect(init.headers["Idempotency-Key"]).toMatch(/^rentsafe-account-L[12]$/);
    }
    expect(Object.isFrozen(provider.ACCOUNT_RESPONSIBILITIES)).toBe(true);
  });

  test("a checkout is a destination charge with the server's amounts", async () => {
    fetchMock.mockResolvedValue(reply(200, { checkout_id: "chk_1", checkout_url: "https://pay", expires_at: "2027-01-01T01:00:00Z" }));
    await provider.createCheckout({
      paymentId: "p1",
      reference: "RS-PAY-2027-000001",
      totalKobo: 7098333,
      platformFeeKobo: 369167,
      destinationAccountId: "acct_1",
      paymentMethodTypes: ["NGN_BANK_TRANSFER"],
      customer: { email: "t@x.ng", name: "Ada" },
      successUrl: "https://app/s",
      cancelUrl: "https://app/c",
      idempotencyKey: "rentsafe-checkout-p1",
    });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.pricing).toEqual({ currency: "NGN", amount: "70983.33", price_type: "fixed" });
    expect(body.platform_fee).toBe("3691.67");
    expect(body.transfer_data).toEqual({ destination: "acct_1" });
    expect(body.metadata).toEqual({ paymentId: "p1" });
    expect(fetchMock.mock.calls[0][1].headers["Idempotency-Key"]).toBe("rentsafe-checkout-p1");
  });

  test("a payout destination leaves the provider with the last four digits only", async () => {
    fetchMock.mockResolvedValue(
      reply(200, {
        id: "pd_1",
        type: "bank_account",
        currency: "NGN",
        is_usable: true,
        account_number: "0123456789",
        account_name: "CHUKWUMA NWOSU",
        bank_name: "GTBank",
      }),
    );
    const d = await provider.getPayoutDestination({ accountId: "acct_1", destinationId: "pd_1" });
    expect(d.last4).toBe("6789");
    expect(JSON.stringify(d)).not.toContain("0123456789");
    expect(fetchMock.mock.calls[0][1].headers["X-Account-Id"]).toBe("acct_1");
  });

  test("a charge's amounts come back in kobo", async () => {
    fetchMock.mockResolvedValue(
      reply(200, {
        payment_id: "ch_1",
        status: "SUCCEEDED",
        currency: "NGN",
        amount: "70983.33",
        amount_paid: "70983.33",
        platform_fee: "3691.67",
        destination_amount: "67291.66",
        fees: { amount: "71.00", currency: "NGN" },
        meta: { paymentId: "p1" },
        payment_method: "NGN_BANK_TRANSFER",
      }),
    );
    const c = await provider.getCharge("ch_1");
    expect(c).toMatchObject({
      status: "succeeded",
      amount: 7098333,
      platformFee: 369167,
      destinationAmount: 6729166,
      bachsFee: 7100,
      paymentId: "p1",
      method: "bank_transfer",
    });
  });

  test("GETs retry on 5xx; writes don't (Bachs may have acted)", async () => {
    fetchMock
      .mockResolvedValueOnce(reply(503, {}))
      .mockResolvedValueOnce(reply(200, { id: "acct_1", capabilities: { payouts: { status: "active" } } }));
    await expect(provider.getAccount("acct_1")).resolves.toMatchObject({ payoutsStatus: "active" });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(reply(500, { detail: "boom" }));
    await expect(provider.refund({ chargeId: "ch_1", reference: "r", reason: "x", idempotencyKey: "k" })).rejects.toMatchObject({
      name: "BachsError",
      transient: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("the Authorization header carries the key; errors never do", async () => {
    fetchMock.mockResolvedValue(reply(401, { detail: "Invalid API key" }));
    const err = await provider.getCharge("ch_1").catch((e) => e);
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe(`Bearer ${process.env.BACHS_SECRET_KEY}`);
    expect(err.message).not.toContain(process.env.BACHS_SECRET_KEY);
  });
});

describe("webhook signature (X-Bachs-Signature-V2)", () => {
  const secret = process.env.BACHS_WEBHOOK_SECRET;
  const raw = Buffer.from(JSON.stringify({ id: "evt_1", type: "checkout.completed" }));
  const now = 1_800_000_000;
  const sig = (t, body = raw, key = secret) => crypto.createHmac("sha256", key).update(`${t}.`).update(body).digest("hex");
  const verify = (header, at = now) => provider.verifyWebhook(raw, { "x-bachs-signature-v2": header }, at);

  test("valid", () => expect(verify(`t=${now},v1=${sig(now)}`)).toEqual({ ok: true }));
  test("any v1 may match (secret rotation)", () => {
    expect(verify(`t=${now},v1=${sig(now, raw, "old_secret")},v1=${sig(now)}`)).toEqual({ ok: true });
  });
  test("missing", () => expect(provider.verifyWebhook(raw, {}, now).reason).toBe("missing_signature"));
  test("malformed", () => expect(verify("v1=abc").reason).toBe("malformed_signature"));
  test("wrong secret", () => expect(verify(`t=${now},v1=${sig(now, raw, "nope")}`).reason).toBe("bad_signature"));
  test("body changed", () => {
    expect(provider.verifyWebhook(Buffer.from("{}"), { "x-bachs-signature-v2": `t=${now},v1=${sig(now)}` }, now).reason).toBe(
      "bad_signature",
    );
  });
  test("older than 300 seconds", () => {
    expect(verify(`t=${now - 301},v1=${sig(now - 301)}`).reason).toBe("stale_timestamp");
    expect(verify(`t=${now - 299},v1=${sig(now - 299)}`)).toEqual({ ok: true });
  });
  test("needs the raw body, not parsed JSON", () => {
    expect(provider.verifyWebhook({ id: "evt_1" }, { "x-bachs-signature-v2": `t=${now},v1=${sig(now)}` }, now).reason).toBe(
      "raw_body_missing",
    );
  });
});

describe("one payments code path", () => {
  const fs = require("fs");
  const path = require("path");
  const root = path.join(__dirname, "../../..");
  const files = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === "node_modules" || e.name === "tests" ? [] : files(full);
      return e.name.endsWith(".js") ? [full] : [];
    });

  test("nothing outside src/payments imports the Bachs provider", () => {
    const outside = files(path.join(root, "src"))
      .filter((f) => !f.startsWith(path.join(root, "src", "payments")))
      .filter((f) => /bachs\.provider/.test(fs.readFileSync(f, "utf8")));
    expect(outside).toEqual([]);
  });

  test("the old bachsService integration is gone", () => {
    const mentions = files(path.join(root, "src")).filter((f) =>
      /bachsService|paymentService|verifyBachsWebhook/.test(fs.readFileSync(f, "utf8")),
    );
    expect(mentions).toEqual([]);
  });
});
