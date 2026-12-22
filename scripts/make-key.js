'use strict';

// Makes the private key for D2L_PRIVATE_KEY (keep it secret: .env or Render, never git).
//   npm run make-key
// The tool serves the matching public key at /d2l-api/jwks.

const { generateKeyPairSync } = require('node:crypto');

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).trim().replace(/\n/g, '\\n');
console.log(`D2L_PRIVATE_KEY="${pem}"`);
