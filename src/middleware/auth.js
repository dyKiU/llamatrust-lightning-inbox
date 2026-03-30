/**
 * API key authentication middleware.
 * Llamatrust sends: Authorization: Bearer <API_KEY>
 */

function requireApiKey(apiKey) {
  return (req, res, next) => {
    if (!apiKey) return next(); // no key configured = open (dev only)
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
    if (token !== apiKey) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    next();
  };
}

module.exports = { requireApiKey };
