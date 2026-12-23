'use strict';
// Checks that src/api/health/endpoints.json lists the Brightspace routes the code uses, and that the
// document in docs/ matches it. Run: npm run check-endpoints
const fs = require('node:fs');
const path = require('node:path');
const inventory = require('../src/api/health/endpoints.json');
const required = [
  ['lp-source-course-create', 'src/tools/course-creator/client.js'], ['lp-course-offering-create', 'src/tools/offering-creator/client.js'], ['lp-course-template-create', 'src/tools/offering-creator/client.js'],
  ['lp-source-course-reoffer', 'src/tools/course-reoffer/client.js'], ['lp-orgstructure-parents-get', 'src/tools/course-reoffer/client.js'], ['le-ccb-copy-logs', 'src/tools/course-reoffer/client.js'], ['le-course-copy-status', 'src/tools/course-reoffer/client.js'],
  ['lp-source-course-deploy', 'src/tools/course-deployer/client.js'],
  ['lp-course-status-put', 'src/tools/course-deployer/client.js'], ['lp-orgstructure-list', 'src/course-codes/index.js'],
  ['lp-course-status-put', 'src/tools/offering-updater/client.js'], ['lp-orgstructure-parents-get', 'src/tools/offering-updater/client.js'], ['lp-orgstructure-parent-add', 'src/tools/offering-updater/client.js'], ['lp-orgstructure-parent-remove', 'src/tools/offering-updater/client.js'],
  ['le-assignment-list', 'src/tools/activity-dates/activities/assignments.js'],
  ['le-quiz-list', 'src/tools/activity-dates/activities/quizzes.js'], ['le-discussion-forums', 'src/tools/activity-dates/activities/discussions.js'],
  ['le-course-copy-submit', 'src/tools/course-copy/client.js'], ['le-course-copy-status', 'src/tools/course-copy/client.js'],
  ['le-ccb-copy-logs', 'src/tools/course-deployer/monitor.js'], ['versions-check', 'src/api/health/service.js']
];
const ids = new Set();
for (const endpoint of inventory.endpoints) {
  if (!endpoint.id || ids.has(endpoint.id)) throw Error(`Missing or duplicate endpoint id: ${endpoint.id}`);
  ids.add(endpoint.id);
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(endpoint.method)) throw Error(`Invalid method: ${endpoint.id}`);
  if (!endpoint.pattern || !endpoint.component || !Array.isArray(endpoint.sourceFiles) || !endpoint.sourceFiles.length) throw Error(`Incomplete endpoint: ${endpoint.id}`);
  if (endpoint.documentedMinimum === undefined || endpoint.applicationMinimum === undefined || endpoint.docs === undefined || !endpoint.verifiedAt || !endpoint.contractEvidence) throw Error(`Missing evidence fields: ${endpoint.id}`);
  const verification = endpoint.contractVerification;
  if (!verification || !['verified', 'not_verified'].includes(verification.status) || !Array.isArray(verification.sources)) throw Error(`Missing structured contract verification: ${endpoint.id}`);
  if (verification.status === 'verified' && (!verification.verifiedAt || !verification.sources.length || !verification.summary)) throw Error(`Incomplete verified contract evidence: ${endpoint.id}`);
  for (const risk of endpoint.versionRisks || []) if (!risk.verifiedAt || !Array.isArray(risk.sources) || !risk.sources.length || !risk.message || !['critical', 'at_risk'].includes(risk.status)) throw Error(`Incomplete endpoint version-risk evidence: ${endpoint.id}`);
  for (const file of endpoint.sourceFiles) if (!fs.existsSync(path.join(__dirname, '..', file))) throw Error(`Missing source file for ${endpoint.id}: ${file}`);
}
for (const [id, file] of required) if (!ids.has(id) || !inventory.endpoints.find(e => e.id === id).sourceFiles.includes(file)) throw Error(`Known API call site is missing from inventory: ${id} (${file})`);
const markdown = fs.readFileSync(path.join(__dirname, '..', 'docs/brightspace-api-endpoints.md'), 'utf8');
for (const endpoint of inventory.endpoints) if (!markdown.includes(`| ${endpoint.id} |`)) throw Error(`docs/brightspace-api-endpoints.md is missing ${endpoint.id}`);
for (const endpoint of inventory.endpoints) if (!markdown.includes(`| ${endpoint.id} |`) || !markdown.includes(endpoint.contractVerification.status.replaceAll('_', ' '))) throw Error(`docs/brightspace-api-endpoints.md contract verification is out of sync: ${endpoint.id}`);
console.log(`Validated ${inventory.endpoints.length} endpoints.`);
