'use strict';

// Global setup of `npm test`: a real, throwaway PostgreSQL for the whole run.
// Set TEST_DATABASE_URL to use another server; the tests create their own databases in it.

const { mkdtemp, rm } = require('node:fs/promises');
const { randomBytes } = require('node:crypto');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

let server, folder;

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

async function globalSetup() {
  if (process.env.TEST_DATABASE_URL) return;
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  folder = await mkdtemp(path.join(os.tmpdir(), 'bulk-course-tools-test-'));
  const port = await freePort(), password = randomBytes(12).toString('hex');
  server = new EmbeddedPostgres({
    databaseDir: path.join(folder, 'data'), port, user: 'postgres', password, persistent: false,
    initdbFlags: ['--encoding=UTF8', '--locale=C'], postgresFlags: ['-c', 'max_connections=200', '-c', 'fsync=off'], onLog() {}, onError() {},
  });
  await server.initialise();
  await server.start();
  process.env.TEST_DATABASE_URL = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`;
}

async function globalTeardown() {
  await server?.stop();
  if (folder) await rm(folder, { recursive: true, force: true });
}

module.exports = { globalSetup, globalTeardown };
