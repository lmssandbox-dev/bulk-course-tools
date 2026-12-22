'use strict';

// PostgreSQL access shared by every module: one pool, transactions, and the schema.
//
// Works through Neon's pooled connection string (PgBouncer in transaction mode), so nothing here
// relies on session state: no SET, no LISTEN/NOTIFY, no session advisory locks.
//
// Every error raised by the database is marked `persistenceFailure`. The job engine uses the mark
// to tell "progress could not be saved" from "Brightspace refused the request".

const fs = require('node:fs');
const { Pool, types } = require('pg');

types.setTypeParser(20, Number); // BIGINT: counters and epoch milliseconds, all below 2^53

const SCHEMA_LOCK = 726354001; // any constant; keeps two starting instances from racing

function persistence(error) {
  if (error && typeof error === 'object') error.persistenceFailure = true;
  return error;
}

function createDatabase({ databaseUrl, databaseSsl = false, max = 10 }) {
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: databaseSsl ? { rejectUnauthorized: true } : undefined,
    max,
    connectionTimeoutMillis: 15000, // a suspended Neon compute needs a moment to wake
    idleTimeoutMillis: 30000,
  });
  // Neon closes idle connections when it suspends. Without this listener that would end the process.
  pool.on('error', error => console.warn(`[database] idle connection closed: ${error.code ?? error.message}`));

  async function query(text, params) {
    try { return await pool.query(text, params); } catch (error) { throw persistence(error); }
  }

  // Runs fn({ query }) in one transaction. An error thrown by fn itself passes through unmarked.
  async function transaction(fn, { readOnly = false } = {}) {
    let client;
    try { client = await pool.connect(); } catch (error) { throw persistence(error); }
    const run = async (text, params) => {
      try { return await client.query(text, params); } catch (error) { throw persistence(error); }
    };
    let broken;
    try {
      await run(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
      const result = await fn({ query: run });
      await run('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (rollbackError) { broken = rollbackError; }
      throw error;
    } finally {
      client.release(broken);
    }
  }

  // Applies each module's schema.sql, in order. The files are idempotent.
  async function applySchema(files) {
    await transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock($1)', [SCHEMA_LOCK]);
      for (const file of files) await db.query(fs.readFileSync(file, 'utf8'));
    });
  }

  return { pool, query, transaction, applySchema, close: () => pool.end() };
}

// JSON for a JSONB column. JSONB rejects NUL characters and unpaired surrogates, which a CSV may hold.
function toJson(value) {
  const text = JSON.stringify(value);
  if (text === undefined) return 'null';
  if (!/\\u0000|\\ud[89a-f]/i.test(text)) return text;
  return JSON.stringify(value, (_key, item) => (typeof item === 'string' ? item.replaceAll('\0', '').toWellFormed() : item));
}

module.exports = { createDatabase, toJson };
