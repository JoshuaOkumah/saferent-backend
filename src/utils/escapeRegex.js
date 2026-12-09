/**
 * Escape a string so it matches literally inside a RegExp.
 * Use on any user input before `new RegExp(...)` or `$regex`.
 */
const escapeRegex = (value) =>
  String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

module.exports = escapeRegex;
