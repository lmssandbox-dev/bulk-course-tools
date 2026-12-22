'use strict';

const { randomBytes } = require('node:crypto');
const { createDatabase } = require('../../src/database');
const { SCHEMAS } = require('../../src/app');

// An empty database with the app's tables. Removed after the tests of the file (or of t).
async function testDatabase(t, { schema = true } = {}) {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('Run the tests with "npm test", or set TEST_DATABASE_URL.');
  const admin = createDatabase({ databaseUrl: url, databaseSsl: false, max: 1 }), name = `test_${randomBytes(6).toString('hex')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const databaseUrl = Object.assign(new URL(url), { pathname: `/${name}` }).href;
  const database = createDatabase({ databaseUrl, databaseSsl: false });
  if (schema) await database.applySchema(SCHEMAS);
  t.after(async () => {
    await database.close();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.close();
  });
  return Object.assign(database, { databaseUrl });
}

module.exports = { testDatabase };
