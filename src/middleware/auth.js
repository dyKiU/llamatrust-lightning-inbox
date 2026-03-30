const ClientTokenModel = require('../models/clientToken');

function extractBearerToken(req) {
  const auth = req.headers.authorization || '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : null;
}

function requireClientAuth({ apiKey, db, enabled = false }) {
  return (req, res, next) => {
    if (!enabled && !apiKey) return next();

    const token = extractBearerToken(req);
    if (!token) return res.status(401).json({ error: 'Unauthorized' });

    if (apiKey && token === apiKey) {
      req.auth = { type: 'global_api_key' };
      return next();
    }

    const tokenHash = ClientTokenModel.hashToken(token);
    const clientToken = ClientTokenModel.getActiveClientTokenByHash(db, tokenHash);
    if (!clientToken) return res.status(401).json({ error: 'Unauthorized' });

    ClientTokenModel.touchClientToken(db, clientToken.id);
    req.auth = {
      type: 'client_token',
      client_token_id: clientToken.id,
      rate_limit_tier: clientToken.rate_limit_tier
    };
    next();
  };
}

module.exports = { extractBearerToken, requireClientAuth };
