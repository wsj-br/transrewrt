/**
 * Route guards for web API routers. `requireWebSession` (src/server/routes/auth.js) runs first and sets
 * req.authSession; these guards only decide whether that session may proceed.
 */

/** Any signed-in user. Returns 401 when the session carries no user identity. */
function requireUser(req, res, next) {
  if (!req.authSession?.userId) {
    return res.status(401).json({ error: "Authentication required" });
  }
  next();
}

/** Administrators only. Returns 401 when unauthenticated and 403 for signed-in non-admins. */
function requireAdmin(req, res, next) {
  if (!req.authSession?.userId) {
    return res.status(401).json({ error: "Authentication required" });
  }
  if (req.authSession.role !== "admin") {
    return res.status(403).json({ error: "Admin access required" });
  }
  next();
}

module.exports = { requireUser, requireAdmin };
