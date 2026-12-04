const express = require("express");
const router = express.Router();

const { handleBachsWebhook } = require("../controllers/webhook.controller");
const verifyBachsWebhook = require("../middleware/verifyBachsWebhook");

// NOTE: raw body parsing is applied in app.js BEFORE this route is mounted,
// since express.json() must not run on this path.
router.post("/bachs", verifyBachsWebhook, handleBachsWebhook);

module.exports = router;
