const cloudinary = require("../config/cloudinary");

// Agreement PDFs are raw uploads. Cloudinary refuses public delivery of PDFs
// on many accounts (401 "deny or ACL failure"), and an agreement shouldn't be
// readable by anyone holding its URL anyway. So the API fetches the file with
// a short-lived signed download URL and streams it to the lease's parties.

const LINK_SECONDS = 60;

/**
 * Fetch an agreement PDF from Cloudinary.
 * Resolves with a Buffer; rejects with an Error carrying `status` when
 * Cloudinary answers anything but 200.
 */
const fetchAgreementPdf = async ({ publicId, resourceType = "raw" }) => {
  const url = cloudinary.utils.private_download_url(publicId, "", {
    resource_type: resourceType,
    type: "upload",
    expires_at: Math.floor(Date.now() / 1000) + LINK_SECONDS,
  });

  const res = await fetch(url);
  if (!res.ok) {
    const err = new Error(`Cloudinary download failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return Buffer.from(await res.arrayBuffer());
};

module.exports = { fetchAgreementPdf };
