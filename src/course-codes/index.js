'use strict';

// Finds the courses, templates and other org units of a CSV by their code. Brightspace works with
// ids and has no search for many codes at once, so each different code is one request. Nothing is
// kept between jobs: an answer is always what Brightspace says now.

const { id } = require('../shared/id');
const { pool } = require('../shared/pool');

const WORKERS = 8; // the rate limit (src/api/rate-limit) sets the real speed
const PROGRESS_MS = 1000;
const INCOMPLETE = /^(Brightspace list exceeds its limit|Brightspace pagination cycle detected|Invalid paging metadata|Missing pagination bookmark|Invalid Brightspace list response|Invalid Brightspace pagination link)$/;

const failure = (code, message, status = null) => Object.assign(new Error(message), { code, status });
const incomplete = code => failure('CODE_LOOKUP_FAILED', `Brightspace gave an incomplete answer for code ${code}. Upload the file again later.`);
const stops = error => error.code === 'JOB_CANCELLED' || error.persistenceFailure || error.workerLease;

function createCourseCodes({ api, lpRoot, now = Date.now }) {
  // The org units with exactly this code: { Identifier, Code, Name, Type }. Archived ones are not listed.
  async function search(code, check) {
    const url = new URL(`${lpRoot}/orgstructure/`);
    url.searchParams.set('exactOrgUnitCode', code);
    let rows;
    try { rows = await api.list(url.href, undefined, { check, maxPages: 100, maxItems: 5000 }); } catch (error) {
      if (stops(error)) throw error;
      if (INCOMPLETE.test(error.message)) throw incomplete(code);
      const status = [error.status, error.response?.status].find(Number.isInteger);
      throw failure('CODE_LOOKUP_FAILED', status ? `Brightspace could not look up code ${code} (HTTP ${status}). Upload the file again later.` : `Brightspace did not answer for code ${code}. Upload the file again later.`, status);
    }
    const units = new Map();
    for (const row of Array.isArray(rows) ? rows : [null]) {
      let identifier;
      try { identifier = id(row.Identifier); } catch { throw incomplete(code); }
      if (!Number.isSafeInteger(Number(identifier)) || typeof row.Code !== 'string' || !row.Type || typeof row.Type !== 'object') throw incomplete(code);
      if (row.Code === code) units.set(identifier, { Identifier: identifier, Code: row.Code, Name: typeof row.Name === 'string' ? row.Name : '', Type: row.Type });
    }
    return [...units.values()];
  }

  // Looks up every different code once, and saves how far it is about once a second.
  // timer: the prefix of the tool's preview clock. ctx: what the job engine gives to plan().
  // all(code) returns every match; one(code) returns the only match. Both throw what went wrong.
  async function find(job, timer, codes, { check, saveProgress }) {
    const unique = [...new Set(codes.filter(Boolean))], found = new Map();
    const progress = () => { job.progress = { phase: 'codes', processed: found.size, total: unique.length }; job[`${timer}ProgressAt`] = now(); };
    const save = () => saveProgress({ progress: job.progress, [`${timer}StartedAt`]: job[`${timer}StartedAt`], [`${timer}ProgressAt`]: job[`${timer}ProgressAt`] });
    let savedAt = now();
    progress();
    if (unique.length) await save();
    await pool(unique, WORKERS, async code => {
      try { found.set(code, { units: await search(code, check) }); } catch (error) { if (stops(error)) throw error; found.set(code, { error }); }
      progress();
      if (now() - savedAt >= PROGRESS_MS) { savedAt = now(); await save(); }
    }, async () => { await check(); return true; });
    const all = code => { const { units, error } = found.get(code); if (error) throw error; return units; };
    return {
      all,
      one(code) {
        const units = all(code);
        if (!units.length) throw failure('CODE_NOT_FOUND', `Code ${code} was not found in Brightspace.`);
        if (units.length > 1) throw failure('CODE_NOT_UNIQUE', `Code ${code} belongs to ${units.length} courses in Brightspace. Give each one its own code and upload the file again.`);
        return units[0];
      },
    };
  }
  return { find, search };
}

module.exports = { createCourseCodes };
