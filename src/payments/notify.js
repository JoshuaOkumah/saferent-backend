// Emails from the payments code: to landlords, and alerts to RentSafe's
// admins (every user with the admin role). Never includes keys, signatures
// or full bank details. Sending never throws: a failed email is logged and
// the money flow carries on (the audit record already holds the facts).

const User = require("../models/User");
const { sendEmail } = require("../utils/sendEmail");

const escape = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const wrap = (title, paragraphs) => `
  <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 32px; background: #f9f9f9; border-radius: 8px;">
    <h2 style="color: #1a1a1a; margin-bottom: 8px;">${escape(title)}</h2>
    ${paragraphs.map((p) => `<p style="color: #444; font-size: 15px; line-height: 1.5;">${p}</p>`).join("\n")}
  </div>`;

const safeSend = async (message) => {
  try {
    await sendEmail(message);
    return true;
  } catch (err) {
    console.error(`[payments] Email "${message.subject}" not sent: ${err.message}`);
    return false;
  }
};

/** Alert every admin. `lines` are plain text; they're escaped here. */
const alertAdmins = async (subject, lines) => {
  const admins = await User.find({ role: "admin", accountStatus: "Active" }).select("email");
  if (admins.length === 0) {
    console.error(`[payments] ADMIN ALERT (no admin users to email): ${subject}`);
    return false;
  }
  const html = wrap(subject, lines.map(escape));
  const results = await Promise.all(admins.map((a) => safeSend({ to: a.email, subject: `[RentSafe payments] ${subject}`, html })));
  return results.some(Boolean);
};

const sendBankChangeCode = (to, code) =>
  safeSend({
    to,
    subject: "Your code to change your payout account",
    html: wrap("Change your payout account", [
      "Use this code to confirm the change. It expires in 10 minutes.",
      `<span style="font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #1a1a1a;">${escape(code)}</span>`,
      "If you didn't ask to change your payout account, don't share this code. Change your password and contact RentSafe support.",
    ]),
  });

const sendPayoutAccountChanged = (to, heldUntil) =>
  safeSend({
    to,
    subject: "Your payout account was changed",
    html: wrap("Your payout account was changed", [
      "The bank account your rent is paid into is being changed on RentSafe.",
      `For your protection, payouts are held until ${escape(heldUntil.toUTCString())}.`,
      "If you didn't make this change, contact RentSafe support immediately and change your password.",
    ]),
  });

const sendPayoutFailed = (to, reason) =>
  safeSend({
    to,
    subject: "A payout to your bank failed",
    html: wrap("A payout to your bank failed", [
      "RentSafe couldn't pay rent into your bank account. The money is safe in your RentSafe balance.",
      reason ? `The bank said: ${escape(reason)}` : "",
      "Check your payout account in Settings, and change it if the details are wrong.",
    ]),
  });

module.exports = { alertAdmins, sendBankChangeCode, sendPayoutAccountChanged, sendPayoutFailed };
