'use strict';

// D2L_PRIVATE_KEY is read however it is pasted (no database needed).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { readPrivateKey } = require('../../src/api/oauth');

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const n = publicKey.export({ format: 'jwk' }).n;
const reads = raw => assert.equal(crypto.createPublicKey(readPrivateKey(raw)).export({ format: 'jwk' }).n, n);

test('D2L_PRIVATE_KEY: every way of pasting it works', () => {
  reads(pem); // real line breaks
  reads(pem.trim().replace(/\n/g, '\\n')); // \n for line breaks (npm run make-key)
  reads(`"${pem.trim().replace(/\n/g, '\\n')}"`); // ...in double quotes
  reads(`'${pem}'`); // in single quotes
  reads(pem.replace(/\n/g, ' ')); // line breaks squeezed into spaces
  reads(pem.replace(/\n/g, '\r\n')); // Windows line breaks
  reads(Buffer.from(pem).toString('base64')); // base64 of the PEM
  reads(privateKey.export({ type: 'pkcs1', format: 'pem' })); // BEGIN RSA PRIVATE KEY
});

test('D2L_PRIVATE_KEY: clear errors that name the setting', () => {
  assert.throws(() => readPrivateKey('REPLACE_ME_private_key_pem'), /D2L_PRIVATE_KEY: still the placeholder/);
  assert.throws(() => readPrivateKey(publicKey.export({ type: 'spki', format: 'pem' })), /D2L_PRIVATE_KEY: this is a PUBLIC KEY/);
  assert.throws(() => readPrivateKey('-----BEGIN PRIVATE KEY-----\nabc'), /D2L_PRIVATE_KEY: no BEGIN and END lines/);
  assert.throws(() => readPrivateKey(pem.replace(/[A-Za-z]{10}\n/, '\n')), /D2L_PRIVATE_KEY: the key text is damaged/);
  assert.throws(() => readPrivateKey('hello'), /D2L_PRIVATE_KEY: no BEGIN and END lines/);
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  assert.throws(() => readPrivateKey(ec.export({ type: 'pkcs8', format: 'pem' })), /must be an RSA key/);
});
