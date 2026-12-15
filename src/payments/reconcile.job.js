// Reconciliation.
//
// Hourly:
//  - every payment pending for more than 30 minutes is re-checked with Bachs
//    (a missed checkout.completed or checkout.expired webhook);
//  - daily payouts are restored for verified accounts past their hold.
// Daily:
//  - payments from the last 3 days are compared with their Bachs charges;
//  - each landlord's recent Bachs payouts are compared with ours;
//  - any difference is emailed to the admins.
//
// Scheduled in-process by startPaymentJobs() (server.js), or run once:
//   node src/payments/reconcile.job.js hourly
//   node src/payments/reconcile.job.js daily

const Payment = require("../models/Payment");
const PayoutAccount = require("../models/PayoutAccount");
const Payout = require("../models/Payout");
const provider = require("./providers/bachs.provider");
const payments = require("./payment.service");
const payouts = require("./payout.service");
const notify = require("./notify");

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const CTX = { actorRole: "system" };

const runHourly = async (now = new Date()) => {
  const stale = await Payment.find({ status: "pending", createdAt: { $lte: new Date(now.getTime() - 30 * MINUTE) } }).limit(500);
  const results = {};
  for (const payment of stale) {
    try {
      const outcome = await payments.recheckPending(payment, CTX);
      const key = String(outcome).split(":")[0];
      results[key] = (results[key] || 0) + 1;
    } catch (err) {
      results.errors = (results.errors || 0) + 1;
      console.error(`[reconcile] Re-check of ${payment.reference} failed: ${err.message}`);
    }
  }
  const restored = await payouts.restoreDailyPayouts(now);
  return { rechecked: stale.length, results, payoutsRestored: restored };
};

const runDaily = async (now = new Date()) => {
  const differences = [];
  const since = new Date(now.getTime() - 3 * DAY);

  // Payments against their charges.
  const recent = await Payment.find({ bachsChargeId: { $ne: null }, paidAt: { $gte: since } });
  for (const payment of recent) {
    try {
      const charge = await provider.getCharge(payment.bachsChargeId);
      const received = ["paid", "paid_out", "disputed"].includes(payment.status);
      const problems = payments.chargeProblems(payment, charge, payment.amounts.platformFee);
      if (received && problems.length) differences.push(`${payment.reference}: ${problems.join(", ")}`);
      if (payment.status === "refunded" && !["refunded", "partially_refunded", "auto_refunded"].includes(charge.status)) {
        differences.push(`${payment.reference}: refunded here, ${charge.status} at Bachs`);
      }
      if (payment.amounts.bachsFee === null && charge.bachsFee !== null) {
        await Payment.updateOne({ _id: payment._id, "amounts.bachsFee": null }, { $set: { "amounts.bachsFee": charge.bachsFee } });
      }
    } catch (err) {
      differences.push(`${payment.reference}: couldn't read charge (${err.message})`);
    }
  }

  // Payouts against ours.
  const accounts = await PayoutAccount.find({ status: { $in: ["verified", "pending", "disabled"] }, verifiedAt: { $ne: null } });
  for (const account of accounts) {
    try {
      const remote = (await provider.listPayouts({ accountId: account.bachsAccountId, limit: 100 })).filter(
        (p) => p.createdAt && p.createdAt >= since,
      );
      const ours = new Map(
        (await Payout.find({ bachsAccountId: account.bachsAccountId, occurredAt: { $gte: new Date(since.getTime() - DAY) } })).map((p) => [
          p.bachsPayoutId,
          p,
        ]),
      );
      for (const p of remote) {
        const mine = ours.get(p.payoutId);
        if (["completed", "failed"].includes(p.status) && !mine)
          differences.push(`payout ${p.payoutId} (${p.status}) has no webhook record`);
        else if (mine && ["completed", "failed"].includes(p.status) && mine.status !== p.status) {
          differences.push(`payout ${p.payoutId}: ${mine.status} here, ${p.status} at Bachs`);
        }
      }
      if (account.payoutSchedule === "daily" && account.status !== "verified") {
        differences.push(`payout account ${account._id} is ${account.status} but on daily payouts`);
      }
    } catch (err) {
      differences.push(`payout account ${account._id}: couldn't list payouts (${err.message})`);
    }
  }

  if (differences.length) {
    await notify.alertAdmins(`Reconciliation found ${differences.length} difference(s)`, differences.slice(0, 200));
  }
  return { paymentsChecked: recent.length, accountsChecked: accounts.length, differences };
};

// ─── Scheduling ──────────────────────────────────────────────────────────────

const DAILY_HOUR_UTC = 5; // 06:00 in Lagos, after the previous day's 16:00 payouts

const msUntilNextDaily = (now = new Date()) => {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), DAILY_HOUR_UTC));
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  return next - now;
};

const safely = (name, fn) => async () => {
  try {
    const result = await fn();
    console.log(`[reconcile] ${name} done`, JSON.stringify(result).slice(0, 500));
  } catch (err) {
    console.error(`[reconcile] ${name} failed: ${err.message}`);
  }
};

/** Start the hourly and daily jobs in this process. Returns a stop function. */
const startPaymentJobs = () => {
  const hourly = setInterval(safely("hourly", runHourly), HOUR);
  let daily = null;
  const scheduleDaily = () => {
    daily = setTimeout(async () => {
      await safely("daily", runDaily)();
      scheduleDaily();
    }, msUntilNextDaily());
    // Like the hourly timer: never the only thing keeping the process alive.
    daily.unref();
  };
  scheduleDaily();
  hourly.unref();
  return () => {
    clearInterval(hourly);
    clearTimeout(daily);
  };
};

module.exports = { runHourly, runDaily, startPaymentJobs, msUntilNextDaily };

// ─── One-off: node src/payments/reconcile.job.js hourly|daily ────────────────
if (require.main === module) {
  require("dotenv").config();
  const connectDB = require("../config/db");
  const mongoose = require("mongoose");
  const which = process.argv[2];
  const job = which === "hourly" ? runHourly : which === "daily" ? runDaily : null;
  if (!job) {
    console.error("Usage: node src/payments/reconcile.job.js hourly|daily");
    process.exit(1);
  }
  connectDB()
    .then(job)
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      return mongoose.disconnect();
    })
    .catch(async (err) => {
      console.error(err.message);
      await mongoose.disconnect();
      process.exit(1);
    });
}
