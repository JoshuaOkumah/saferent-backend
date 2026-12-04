/**
 * Unit tests for the Bachs provider service — request shape, authentication,
 * amount format, idempotency, retries and error mapping.
 * Outbound HTTP is stubbed at the `fetch` boundary so the real request
 * construction is exercised.
 */
const bachsService = require("../../../src/services/bachsService");
const bachsConfig = require("../../../src/config/bachs");

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

describe("bachsService.createCheckoutSession", () => {
  let fetchMock;
  const originalFetch = global.fetch;

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  test("POSTs to /v1/checkout-sessions with Bearer auth and JSON body", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(201, {
        checkout_id: "chk_abc",
        checkout_url: "https://checkout.bachs.io/c/abc",
        status: "open",
        expires_at: "2026-01-24T15:30:00.000Z",
      }),
    );

    await bachsService.createCheckoutSession({
      amount: 500000,
      currency: "NGN",
      reference: "RS-20261002-ABCDEF",
      customerEmail: "tenant@test.com",
      customerName: "John Doe",
      metadata: { paymentId: "64b000000000000000000001" },
      successUrl: "http://localhost:5173/payments/success",
      cancelUrl: "http://localhost:5173/payments/cancel",
      expiresInMinutes: 60,
      idempotencyKey: "rs_RS-20261002-ABCDEF_0",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];

    expect(url).toBe(`${bachsConfig.baseUrl}/v1/checkout-sessions`);
    expect(options.method).toBe("POST");
    expect(options.headers.Authorization).toBe(
      `Bearer ${process.env.BACHS_SECRET_KEY}`,
    );
    expect(options.headers["Content-Type"]).toBe("application/json");
    expect(options.headers.Accept).toBe("application/json");
    expect(options.headers["Idempotency-Key"]).toBe(
      "rs_RS-20261002-ABCDEF_0",
    );

    const body = JSON.parse(options.body);
    expect(body.pricing).toEqual({
      currency: "NGN",
      amount: "500000.00",
      price_type: "fixed",
    });
    expect(typeof body.pricing.amount).toBe("string"); // major units, string
    expect(body.reference).toBe("RS-20261002-ABCDEF");
    expect(body.customer).toEqual({
      email: "tenant@test.com",
      name: "John Doe",
    });
    expect(body.success_url).toBe("http://localhost:5173/payments/success");
    expect(body.cancel_url).toBe("http://localhost:5173/payments/cancel");
    expect(body.expires_in_minutes).toBe(60);
    expect(body.metadata.paymentId).toBe("64b000000000000000000001");
    // exactly one pricing source — never product_cart
    expect(body.product_cart).toBeUndefined();
  });

  test("returns checkoutId / checkoutUrl / expiresAt", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(201, {
        checkout_id: "chk_abc",
        checkout_url: "https://checkout.bachs.io/c/abc",
        status: "open",
        expires_at: "2026-01-24T15:30:00.000Z",
      }),
    );

    const result = await bachsService.createCheckoutSession({
      amount: 1000,
      currency: "NGN",
      reference: "RS-1",
      customerEmail: "a@b.com",
      customerName: "A B",
    });

    expect(result.checkoutId).toBe("chk_abc");
    expect(result.checkoutUrl).toBe("https://checkout.bachs.io/c/abc");
    expect(result.expiresAt).toEqual(new Date("2026-01-24T15:30:00.000Z"));
    expect(result.status).toBe("open");
  });

  test("rejects invalid amounts before contacting Bachs", async () => {
    await expect(
      bachsService.createCheckoutSession({
        amount: -5,
        currency: "NGN",
        reference: "RS-1",
      }),
    ).rejects.toThrow(/Invalid payment amount/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("same Idempotency-Key is reused across retries of one attempt", async () => {
    fetchMock
      .mockRejectedValueOnce(new Error("socket hang up"))
      .mockResolvedValue(jsonResponse(201, { checkout_id: "chk_1", checkout_url: "https://checkout.bachs.io/c/1" }));

    const result = await bachsService.createCheckoutSession({
      amount: 1000,
      currency: "NGN",
      reference: "RS-1",
      customerEmail: "a@b.com",
      customerName: "A B",
      idempotencyKey: "rs_RS-1_0",
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mock.calls.forEach(([, options]) => {
      expect(options.headers["Idempotency-Key"]).toBe("rs_RS-1_0");
    });
    expect(result.checkoutId).toBe("chk_1");
  });

  test("retries 5xx responses and eventually fails as transient", async () => {
    fetchMock.mockResolvedValue(jsonResponse(500, { detail: "boom" }));

    await expect(
      bachsService.createCheckoutSession({
        amount: 1000,
        currency: "NGN",
        reference: "RS-1",
      }),
    ).rejects.toThrow(/Bachs server error: 500/);

    expect(fetchMock).toHaveBeenCalledTimes(bachsConfig.maxRetries);
  });

  test("4xx is NOT retried and surfaces as 502 with provider detail", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(400, { detail: "Amount too small", error_code: "VALIDATION_ERROR" }),
    );

    let error;
    try {
      await bachsService.createCheckoutSession({
        amount: 1000,
        currency: "NGN",
        reference: "RS-1",
      });
    } catch (err) {
      error = err;
    }

    expect(error).toBeDefined();
    expect(error.statusCode).toBe(502);
    expect(error.message).toBe("Amount too small");
    expect(error.providerStatus).toBe(400);
    expect(error.providerErrorCode).toBe("VALIDATION_ERROR");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("401 invalid key surfaces as provider status 401", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(401, { detail: "Invalid API key", error_code: "UNAUTHORIZED" }),
    );

    let error;
    try {
      await bachsService.createCheckoutSession({
        amount: 1000,
        currency: "NGN",
        reference: "RS-1",
      });
    } catch (err) {
      error = err;
    }

    expect(error.statusCode).toBe(502);
    expect(error.providerStatus).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("bachsService.getCharge", () => {
  let fetchMock;
  const originalFetch = global.fetch;

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  test("GETs /v1/payments/charges/{charge_id} with Bearer auth", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        charge_id: "ch_123",
        amount: "500000.00",
        currency: "NGN",
        status: "succeeded",
        metadata: { paymentId: "abc" },
      }),
    );

    const charge = await bachsService.getCharge("ch_123");

    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe(`${bachsConfig.baseUrl}/v1/payments/charges/ch_123`);
    expect(options.method).toBe("GET");
    expect(options.headers.Authorization).toBe(
      `Bearer ${process.env.BACHS_SECRET_KEY}`,
    );
    expect(charge.status).toBe("succeeded");
    expect(charge.amount).toBe("500000.00");
  });

  test("404 is exposed via providerStatus (charge does not exist)", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(404, { detail: "Charge not found", error_code: "NOT_FOUND" }),
    );

    let error;
    try {
      await bachsService.getCharge("ch_missing");
    } catch (err) {
      error = err;
    }

    expect(error.providerStatus).toBe(404);
    expect(error.isTransient).toBeUndefined();
  });
});
