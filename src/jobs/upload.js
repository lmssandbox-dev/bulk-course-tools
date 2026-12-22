'use strict';

// Reads the upload form: a CSV file of up to 5 MB plus the tool's settings.
//
// The form is multipart/form-data on purpose. ltijs reads every JSON and URL-encoded body itself,
// with a 100 KB limit, before any route runs. It leaves multipart alone, so the limit below is the
// only one, and it is the same for every tool.

const express = require('express');

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_FORM_BYTES = MAX_FILE_BYTES + 512 * 1024; // the other fields and the form's own framing

const problem = (status, code, message) => Object.assign(new Error(message), { status, code, expose: true });

const readBody = express.raw({ type: 'multipart/form-data', limit: MAX_FORM_BYTES });

async function parseForm(req, _res, next) {
  if (!Buffer.isBuffer(req.body)) throw problem(415, 'multipart_required', 'Send the CSV file as multipart/form-data.');
  let form;
  try { form = await new Response(req.body, { headers: { 'content-type': req.get('content-type') } }).formData(); }
  catch { throw problem(400, 'invalid_form', 'The upload could not be read. Select the file and try again.'); }

  const file = form.get('file');
  if (!file || typeof file === 'string') throw problem(400, 'file_required', 'Select a CSV file.');
  if (file.size > MAX_FILE_BYTES) throw problem(413, 'file_too_large', 'The CSV file is larger than 5 MB. Split it into smaller files.');
  let csv;
  // A file saved in another encoding would silently change accented names, so it is refused.
  try { csv = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()); }
  catch { throw problem(400, 'INVALID_CSV', 'The file is not UTF-8. In Excel, save it as "CSV UTF-8 (Comma delimited)".'); }
  if (csv.includes('\0')) throw problem(400, 'INVALID_CSV', 'The file is not a plain-text CSV.');

  const fields = {};
  for (const key of new Set(form.keys())) {
    if (key === 'file') continue;
    const values = form.getAll(key).filter(value => typeof value === 'string');
    fields[key] = values.length > 1 ? values : values[0];
  }
  if (typeof fields.rules === 'string') {
    try { fields.rules = JSON.parse(fields.rules); } catch { throw problem(400, 'INVALID_SCHEDULING_RULES', 'The scheduling rules could not be read.'); }
  }
  req.upload = { fileName: file.name.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 255), input: { ...fields, csv } };
  next();
}

module.exports = { upload: [readBody, parseForm], MAX_FILE_BYTES };
