#!/usr/bin/env node
// One real rent payment through the Bachs SANDBOX, end to end, using the same
// services the API uses. Refuses to run with anything but a sandbox key.
//
// Before you start (see the PR / docs for detail):
//   - MongoDB running (replica set), .env with BACHS_ENV=sandbox and a
//     sk_sandbox_ key;
//   - `npm run dev` running, and `bachs listen --forward-to
//     localhost:5000/api/webhooks/bachs --all` with its secret in
//     BACHS_WEBHOOK_SECRET (webhooks drive the name check and payouts);
//   - PAYMENTS_RETURN_URL set to a public URL (Bachs refuses localhost);
//   - a landlord named exactly "Test Bank Account Success" (the name the
//     sandbox bank returns for its test account) with an Active lease and a
//     tenant who has signed in.
//
// Steps:
//   node scripts/sandbox-payment.js setup   <landlord email>
//       → open the link, add bank 033 (UBA), account 0000000000
//   node scripts/sandbox-payment.js status  <landlord email>
//       → after payout_destination.approved: awaiting_confirmation
//   node scripts/sandbox-payment.js confirm <landlord email>
//       → verified; daily payouts switched on
//   node scripts/sandbox-payment.js pay     <tenant email> <leaseId> <YYYY-MM-DD>
//       → open the checkout link, pay by sandbox bank transfer; the script
//         waits (up to 15 min) and prints what Bachs charged

require("dotenv").config();
const mongoose = require("mongoose");
const { paymentsConfig } = require("../src/payments/config");

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const config = paymentsConfig();
if (config.env !== "sandbox" || !config.secretKey.startsWith("sk_sandbox_") || process.env.NODE_ENV === "production") {
  fail("Refusing to run: this script is for the Bachs sandbox only (BACHS_ENV=sandbox, a sk_sandbox_ key, not production).");
}

const User = require("../src/models/User");
const Payment = require("../src/models/Payment");
const payouts = require("../src/payments/payout.service");
const payments = require("../src/payments/payment.service");
const { formatNaira } = require("../src/payments/money");

const CTX = { actorRole: "system" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const userByEmail = async (email, role) => {
  const user = await User.findOne({ email: String(email || "").toLowerCase(), role });
  if (!user) fail(`No ${role} with email ${email}`);
  return user;
};

const naira = (kobo) => (kobo === null || kobo === undefined ? "—" : formatNaira(kobo));

const commands = {
  async setup(email) {
    const landlord = await userByEmail(email, "landlord");
    if (landlord.name !== "Test Bank Account Success") {
      console.warn(
        `Note: the landlord is named "${landlord.name}". The sandbox bank returns "Test Bank Account - Success" for 033/0000000000, so expect a name mismatch.`,
      );
    }
    const { url, expiresAt } = await payouts.setupPayoutAccount(landlord._id, CTX);
    console.log(`Open within 5 minutes (expires ${expiresAt ? expiresAt.toISOString() : "soon"}):\n  ${url}`);
    console.log("Add bank 033 (United Bank for Africa), account number 0000000000.");
    console.log("Then wait for payout_destination.approved in the bachs listen window, and run `status`.");
  },

  async status(email) {
    const landlord = await userByEmail(email, "landlord");
    console.log(JSON.stringify(await payouts.getPayoutAccount(landlord._id), null, 2));
  },

  async confirm(email) {
    const landlord = await userByEmail(email, "landlord");
    const view = await payouts.confirmPayoutAccount(landlord._id, { ...CTX, actor: landlord._id, actorRole: "landlord" });
    console.log(
      `Payouts go to ${view.accountName}, ${view.bankName} ••••${view.last4}. Status: ${view.status}, schedule: ${view.payoutSchedule}.`,
    );
  },

  async pay(email, leaseId, period) {
    if (!leaseId || !period) fail("Usage: pay <tenant email> <leaseId> <YYYY-MM-DD>");
    const tenant = await userByEmail(email, "tenant");
    const user = { id: String(tenant._id), role: "tenant" };
    const { payment, reused } = await payments.createCheckout(
      user,
      { leaseId, period },
      { ...CTX, actor: tenant._id, actorRole: "tenant" },
    );
    const a = payment.amounts;
    console.log(`${reused ? "Reusing" : "Created"} ${payment.reference}`);
    console.log(`  tenant pays ${naira(a.total)} (rent ${naira(a.instalment)} + fee ${naira(a.tenantFee)})`);
    console.log(`  landlord receives ${naira(a.landlordShare)}; platform_fee ${naira(a.platformFee)}`);
    console.log(`Pay here (sandbox bank transfer):\n  ${payment.checkoutUrl}`);
    console.log("Check the page shows exactly the total above, with no extra Bachs fee added.");

    const until = Date.now() + 15 * 60 * 1000;
    while (Date.now() < until) {
      await sleep(10_000);
      const fresh = await Payment.findById(payment._id);
      if (fresh.status === "pending") await payments.recheckPending(fresh, CTX); // in case the webhook is slow
      const now = await Payment.findById(payment._id);
      if (now.status !== "pending") {
        console.log(`\n${now.reference}: ${now.status}`);
        console.log(`  charge ${now.bachsChargeId}, method ${now.method}, Bachs fee ${naira(now.amounts.bachsFee)}`);
        console.log("Next: transfer.created should set transferredAt; payout.paid (16:00 UTC) marks it paid_out.");
        return;
      }
      process.stdout.write(".");
    }
    console.log("\nStill pending after 15 minutes. Run `npm run payments:hourly` later to re-check.");
  },
};

const [command, ...args] = process.argv.slice(2);
if (!commands[command]) fail("Usage: node scripts/sandbox-payment.js setup|status|confirm|pay …");

mongoose
  .connect(process.env.MONGO_URI)
  .then(() => commands[command](...args))
  .then(() => mongoose.disconnect())
  .catch(async (err) => {
    console.error(err.message);
    await mongoose.disconnect();
    process.exit(1);
  });
