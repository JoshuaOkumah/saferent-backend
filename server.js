require("dotenv").config();

// Refuses to start with an unsafe payments setup (e.g. BACHS_ENV=live outside
// production, or a key that doesn't match the environment).
const { paymentsConfig } = require("./src/payments/config");
paymentsConfig();

const app = require("./src/app");
const connectDB = require("./src/config/db");
const { startPaymentJobs } = require("./src/payments/reconcile.job");

const PORT = process.env.PORT || 5000;

connectDB().then(() => {
  app.listen(PORT, () =>
    console.log(`RentSafe server running on port ${PORT}`),
  );
  if (process.env.NODE_ENV !== "test" && process.env.PAYMENT_JOBS !== "off") {
    startPaymentJobs();
  }
});
