/**
 * Baseline HTTP security headers. HSTS is sent only when the request is already HTTPS
 * (`req.secure`, which is true behind a trusted proxy that sets X-Forwarded-Proto).
 */

const HSTS_VALUE = "max-age=15552000; includeSubDomains";

function applySecurityHeaders(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-DNS-Prefetch-Control", "off");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (req.secure) {
    res.setHeader("Strict-Transport-Security", HSTS_VALUE);
  }
  return next();
}

module.exports = {
  HSTS_VALUE,
  applySecurityHeaders,
};
