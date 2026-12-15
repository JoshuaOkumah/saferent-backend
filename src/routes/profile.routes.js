const express = require("express");
const router = express.Router();

const {
  getProfile,
  updateProfile,
  updateProfilePhoto,
  deleteProfilePhoto,
  changePassword,
} = require("../controllers/profile.controller");

const protect = require("../middleware/protect");
const validate = require("../middleware/validate");
const upload = require("../middleware/upload");
const {
  updateProfileRules,
  changePasswordRules,
} = require("../validators/profile.validator");

// All profile routes require authentication
router.use(protect);

// Profile
router.get("/", getProfile);
router.put("/", updateProfileRules, validate, updateProfile);

// Profile photo
router.patch(
  "/photo",
  upload("rentsafe/profiles").single("photo"),
  updateProfilePhoto,
);
router.delete("/photo", deleteProfilePhoto);

// Password change (in-app, requires current password — NOT the forgot password flow)
router.patch("/change-password", changePasswordRules, validate, changePassword);

module.exports = router;
