/**
 * Express proxy trust is opt-in. Set TRUST_PROXY to the exact trusted proxy
 * addresses/CIDRs (or Express aliases such as `loopback`) that connect to this
 * app; never use a blanket truthy hop count on an internet-facing backend.
 */
const getTrustedProxySetting = (value = process.env.TRUST_PROXY) => {
  if (!value || !value.trim()) return false;

  const proxies = value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (proxies.length === 0 || proxies.some((proxy) => ["*", "true", "1"].includes(proxy.toLowerCase()))) {
    throw new Error("TRUST_PROXY must contain explicit trusted proxy addresses, not a wildcard or hop count");
  }

  return proxies.length === 1 ? proxies[0] : proxies;
};

module.exports = { getTrustedProxySetting };
