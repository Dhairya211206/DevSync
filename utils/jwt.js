const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'volatileshell_super_secret_jwt_key_change_in_prod';
const JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'volatileshell_refresh_secret_change_in_prod';

const crypto = require('crypto');

const generateAccessToken = (payload) => {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '2h' });
};

const generateRefreshToken = (payload) => {
  const saltedPayload = {
    ...payload,
    jti: crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'),
  };
  return jwt.sign(saltedPayload, JWT_REFRESH_SECRET, { expiresIn: '7d' });
};

const verifyAccessToken = (token) => {
  return jwt.verify(token, JWT_SECRET);
};

const verifyRefreshToken = (token) => {
  return jwt.verify(token, JWT_REFRESH_SECRET);
};

module.exports = {
  generateAccessToken,
  generateRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
};
