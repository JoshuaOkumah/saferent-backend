require("../helpers/mocks");
const { api } = require("../helpers/request");
const { setupTestDB } = require("../helpers/db");
const { getLandlordWithToken } = require("../helpers/auth");
const { createFullStack } = require("../factories");
const RentalAgreement = require("../../../src/models/RentalAgreement");
const AgreementAudit = require("../../../src/models/AgreementAudit");
const User = require("../../../src/models/User");
const transporter = require("../../../src/config/email");

// POST /api/agreements/:leaseId/remind: the landlord emails the tenant a link
// to sign, at most once per 24 hours per agreement, and it's audited.

setupTestDB();

describe("POST /api/agreements/:leaseId/remind", () => {
  let stack;

  beforeEach(async () => {
    stack = await createFullStack();
  });

  const remind = (token = stack.landlordToken) =>
    api.post(`/api/agreements/${stack.lease._id}/remind`, {}, token);

  test("200 — emails the tenant a sign link and records REMINDER_SENT", async () => {
    const res = await remind();
    expect(res.status).toBe(200);
    expect(res.body.data.sentTo).toBe(stack.tenantUser.email);
    expect(new Date(res.body.data.nextReminderAt) - new Date(res.body.data.sentAt)).toBe(24 * 60 * 60 * 1000);

    const mail = transporter.sendMail.mock.calls.at(-1)[0];
    expect(mail.to).toBe(stack.tenantUser.email);
    expect(mail.subject).toMatch(/waiting for your signature/i);
    expect(mail.html).toContain(`/home/agreement?lease=${stack.lease._id}`);

    const event = await AgreementAudit.findOne({ event: "REMINDER_SENT" });
    expect(event.actorRole).toBe("landlord");
    expect(event.actor.toString()).toBe(stack.landlord._id.toString());
    expect(event.metadata.to).toBe(stack.tenantUser.email);
  });

  test("429 — once per 24 hours, with Retry-After", async () => {
    expect((await remind()).status).toBe(200);
    const again = await remind();
    expect(again.status).toBe(429);
    expect(again.body.message).toMatch(/already sent in the last 24 hours/i);
    expect(Number(again.headers["retry-after"])).toBeGreaterThan(23 * 60 * 60);
    expect(transporter.sendMail).toHaveBeenCalledTimes(1);
    expect(await AgreementAudit.countDocuments({ event: "REMINDER_SENT" })).toBe(1);
  });

  test("allowed again after 24 hours", async () => {
    expect((await remind()).status).toBe(200);
    await RentalAgreement.updateOne(
      { lease: stack.lease._id },
      { $set: { lastReminderAt: new Date(Date.now() - 24 * 60 * 60 * 1000 - 1000) } },
    );
    expect((await remind()).status).toBe(200);
  });

  test("two at once send one email", async () => {
    const results = await Promise.all([remind(), remind()]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 429]);
    expect(transporter.sendMail).toHaveBeenCalledTimes(1);
  });

  test("a failed email doesn't use up the 24 hours", async () => {
    transporter.sendMail.mockRejectedValueOnce(new Error("SMTP down"));
    const failed = await remind();
    expect(failed.status).toBe(502);
    expect(await AgreementAudit.countDocuments({ event: "REMINDER_SENT" })).toBe(0);
    expect((await remind()).status).toBe(200);
  });

  test("400 — the tenant has already signed", async () => {
    await RentalAgreement.updateOne(
      { lease: stack.lease._id },
      { $set: { "tenantSignature.signedAt": new Date(), status: "Partially Signed" } },
    );
    const res = await remind();
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/already signed/i);
  });

  test("400 — the tenant hasn't activated their account", async () => {
    await User.updateOne({ _id: stack.tenantUser._id }, { $set: { accountStatus: "Pending Activation" } });
    const res = await remind();
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/resend their invitation/i);
  });

  test("400 — no document to sign yet", async () => {
    await RentalAgreement.updateOne(
      { lease: stack.lease._id },
      { $set: { "document.secureUrl": null, documentStatus: "needs_regeneration" } },
    );
    const res = await remind();
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/regenerate it/i);
  });

  test("400 — a void agreement", async () => {
    await RentalAgreement.updateOne({ lease: stack.lease._id }, { $set: { status: "Void" } });
    expect((await remind()).status).toBe(400);
  });

  test("404 for another landlord, 403 for the tenant", async () => {
    const { token: otherToken } = await getLandlordWithToken({ email: "remindother@test.com" });
    expect((await remind(otherToken)).status).toBe(404);
    expect((await remind(stack.tenantToken)).status).toBe(403);
    expect(transporter.sendMail).not.toHaveBeenCalled();
  });
});
