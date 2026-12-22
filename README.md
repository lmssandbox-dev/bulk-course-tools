# Bulk Course Tools

An LTI 1.3 tool for Brightspace with four bulk tools and one report format. It runs on Render with a
PostgreSQL database on Neon.

| Tool | What it does | Upload columns |
|---|---|---|
| Course Creator | Creates Source Courses from templates and puts the templates under their Department | see `HEADERS` in `src/tools/course-creator/jobs.js` |
| Course Copy | Copies all or chosen components from one course to another | `OriginOrgUnitId, OriginOrgUnitCode, DestinationOrgUnitId, DestinationOrgUnitCode` |
| Course Deployer | Deploys a Source Course to its replicas: deactivate, deploy, activate | `SourceOrgUnitId, SourceOrgUnitCode, ReplicaOrgUnitId, ReplicaOrgUnitCode` |
| Activity Dates | Sets the dates of assignments, quizzes and discussion topics | `OrgUnitId, OrgUnitCode` |

A file can have 10,000 rows and 5 MB. Every job is the same: upload, preview (only reads),
confirmation, work in the background, report as CSV.

**Status:** the server and the screens are complete. They are tested with a stand-in for Brightspace,
not yet with a real one.

## Folders and tables

Each module has its own folder, and its tables start with the name of the module. The `schema.sql`
of a module is in its folder, and is applied at every start.

| Folder | Module | Tables |
|---|---|---|
| `src/lti` | LTI: registration, login, launch, sessions | `lti_*` |
| `src/api` | Brightspace API: token, rate limit, API health | `api_*` |
| `src/tools/course-creator` | Tool 1 | none of its own |
| `src/tools/course-copy` | Tool 2 | none of its own |
| `src/tools/course-deployer` | Tool 3 | `tool_deployer_*` |
| `src/tools/activity-dates` | Tool 4 | none of its own |
| `src/reports` | The CSV report of each tool, in English, Spanish and Portuguese | none |
| `src/jobs` | Jobs of all tools: upload, preview, confirmation, progress, saving | `jobs_*` |
| `src/org-library` | The nightly copy of org units, used to find a course by its code | `org_library_*` |
| `src/web` | The pages, made with [Brightspace UI](https://github.com/BrightspaceUI/) components | none |
| `src/database`, `src/shared` | Connection and small helpers | none |

`src/app.js` connects the modules and `src/config.js` reads the settings. LTI and API know nothing
about each other or about the tools.

## How a course code is found

Every tool looks for codes in the Org Library first. Two courses can have the same code in Brightspace, so
a code with exactly one current match is still checked against courses the library does not know yet:

- **Up to 25 such codes in a file:** each one is checked in Brightspace, one request per code.
- **More than 25:** the app reads only the org units made since the last synchronization, usually a few
  requests, and checks a code by itself only when one of them has the same code. If that list cannot be
  trusted (see `newerUnits` in `src/org-library/resolver.js`), every code is checked, and the log says
  `org_library_new_units_check_failed`.

A code that is missing, repeated, deleted or unclear in the library is always checked in Brightspace, and so
is every code when the library is more than three days old. A code that belongs to two courses is refused:
use the ID alone for those. Rows with only an ID need no lookup.

A course found in Brightspace is remembered for 15 minutes; "not found" is not, so a new course can be used
as soon as Brightspace finds it. What a large file cannot notice is an *existing* course whose code was
changed since the last synchronization.

## Changing a screen

The pages are in `src/web/client`, and `npm run build` bundles them into `src/web/public/build`.

| To change | Edit |
|---|---|
| Texts, settings and table columns of one tool | its file in `tools/` |
| The home page, the upload step, the check and result steps, Reports | `pages/home.js`, `setup.js`, `job.js`, `reports.js` |
| What a row says in the tables | `src/tools/<tool>/view.js` |
| The words and colors of a status | `states.js` |
| Spanish and Portuguese | `locales/`. The English text is the key; `npm test` tells which ones are missing |
| Spacing and layout | `src/web/public/app.css` |

`npm run demo` starts the whole tool with invented courses and its own database, and prints an address
to open. It needs no Brightspace and no settings.

## Rules the code keeps

- Nothing is written in Brightspace before the confirmation. The database refuses it too
  (`jobs_job_confirmed`).
- The intention of every write is saved before the write is sent. A write with an unclear answer is
  marked *uncertain* and is never sent again.
- Each row and each task of a job is a table row of its own, so the size of a job is not limited by
  the size of one record.
- People see only their own jobs.

## Run it on your computer

Node 24 is needed.

    npm install
    npm run demo              # try it with invented data; no settings needed
    cp .env.example .env      # for the real one: fill it in, then
    npm run build && npm start
    npm run dev               # the same, and starts again when a server file changes
    npm test                  # starts its own PostgreSQL; no other setup
    npm run test:large        # 10,000 rows through three tools; takes several minutes

## Put it on Render and Neon

1. **Neon:** create a project and copy the *pooled* connection string.
2. **Key:** run `npm run make-key`. The result is `D2L_PRIVATE_KEY`. Keep it secret.
3. **Render:** New > Blueprint, choose this repository, and fill in the values it asks for.
   `.env.example` says where each one comes from. `D2L_CLIENT_ID` can be empty at first.
4. **Brightspace, LTI Advantage:** register the tool with

   | Field | Value |
   |---|---|
   | Domain | `https://<host>` |
   | Redirect URL | `https://<host>/lti/launch` |
   | OpenID Connect Login URL | `https://<host>/lti/login` |
   | Keyset URL | `https://<host>/lti/keys` |

   Then make a deployment and a link to `https://<host>/lti/launch`.
5. **Brightspace, OAuth 2.0:** register a *Client Credentials* app with the JWKS URL
   `https://<host>/d2l-api/jwks`, the scopes below and a service user. Put its Client ID in
   `D2L_CLIENT_ID`.

Good to know:

- Render's free service sleeps after 15 minutes without visits. A job that is running then waits, and
  goes on from its last saved step at the next visit. Use a paid plan for large jobs.
- Neon's free database sleeps when idle. `/health` does not use it, so the health check does not keep
  it awake. `/health/database` checks it on request.
- `D2L_API_ALLOWED_ROLES` is `Administrator` in `render.yaml`. The tools act as the service user, so
  whoever is let in can change every course that user can change.

## Scopes

| Needed for | Scopes |
|---|---|
| All tools: finding courses | `organizations:organization:read` `orgunits:course:read` `core:*:*` |
| Org Library | `datasets:bds:read` |
| Course Creator | `orgunits:sourcecourses:write` `organizations:organization:create` `organizations:organization:delete` `organizations:organizationtypes:read` |
| Course Deployer | `manageCourses:deploy:manage` `orgunits:course:update` `orgunits:sourcecourses:read` |
| Activity Dates | `dropbox:folders:read` `dropbox:folders:write` `quizzing:quizzes:read` `quizzing:quizzes:write` `discussions:forums:readonly` `discussions:topics:readonly` `discussions:topics:manage` |

`core:*:*` is [D2L's fallback](https://docs.valence.desire2learn.com/basic/oauth2.html) for routes
that have no scope of their own yet, such as course copy and the copy logs. The service user also
needs the matching permissions in Brightspace. All routes the app uses are in
[docs/brightspace-api-endpoints.md](docs/brightspace-api-endpoints.md).
