const crypto = require('node:crypto');

function generateTestLicense({
  customerName,
  fingerprint,
  expiresAt,
  maxHrAccounts = 0,
  features = [],
  privateKey
}) {
  if (!privateKey) {
    throw new Error('license_private_key_missing');
  }

  const payload = {
    v: 1,
    customer: customerName,
    fingerprint,
    expiresAt,
    maxHrAccounts,
    features,
    issuedAt: new Date().toISOString()
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto.sign(null, Buffer.from(encodedPayload), privateKey);
  return `${encodedPayload}.${signature.toString('base64url')}`;
}

module.exports = {
  generateTestLicense
};
