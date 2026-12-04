const { getTrustedProxySetting } = require("../../../src/config/trustProxy");

describe("trusted proxy configuration", () => {
  test("does not trust forwarded headers by default", () => {
    expect(getTrustedProxySetting("")).toBe(false);
    expect(getTrustedProxySetting(undefined)).toBe(false);
  });

  test("accepts explicit proxy addresses and Express aliases", () => {
    expect(getTrustedProxySetting("loopback")).toBe("loopback");
    expect(getTrustedProxySetting("10.0.0.4, 10.0.0.5")).toEqual([
      "10.0.0.4",
      "10.0.0.5",
    ]);
  });

  test("rejects wildcard and hop-count trust", () => {
    expect(() => getTrustedProxySetting("*")).toThrow(/explicit trusted proxy/i);
    expect(() => getTrustedProxySetting("1")).toThrow(/explicit trusted proxy/i);
    expect(() => getTrustedProxySetting("true")).toThrow(/explicit trusted proxy/i);
  });
});
