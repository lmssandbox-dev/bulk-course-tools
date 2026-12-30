# Bulk Course Tools

An LTI 1.3 tool for Brightspace with seven bulk tools and one report format. It runs on Render with a
PostgreSQL database on Neon.

| Tool | What it does | Upload columns |
|---|---|---|
| Course Creator | Creates Source Courses in existing course templates | `SourceCourseName, SourceCourseCode, TemplateCode` |
| Offering Creator | Creates empty course offerings, and the course templates they need when those do not exist | `OfferingName, OfferingCode, TemplateCode, TemplateName, DepartmentCode, SemesterCode, StartDate, EndDate, Active` |
| Offering Updater | Changes existing course offerings: state, name, dates, semesters, homepage and navigation bar | `OfferingCode`, and any of `NewName, Active, StartDate, EndDate, SemesterCode, HomepageOriginCode, NavbarOriginCode` |
| Activity Dates | Sets the dates of assignments, quizzes and discussion topics | `OrgUnitCode` |
| Course Copy | Copies all or chosen components from one course to another | `OriginOrgUnitCode, DestinationOrgUnitCode` |
| Course Deployer | Deploys a Source Course to its replicas: deactivate, deploy, activate | `SourceOrgUnitCode, ReplicaOrgUnitCode` |
| Course Re-offer | Makes new course offerings with the content of a Source Course | `SourceCourseCode, OfferingName, OfferingCode, SemesterCode, StartDate, EndDate, Active` |

Courses and templates are always given by org code, never by Brightspace id. A file can have 10,000 rows and 5 MB. Every job is the same: upload, preview (only reads),
confirmation, work in the background, report as CSV.

**Copies.** While a job with open copies, or a list that has it, is open in a browser, the app also asks about
them by itself: after a minute, then less often, for a day, and about 200 copies at a time (`src/jobs/auto-check.js`).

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
| `src/tools/offering-creator` | Tool 5 | none of its own |
| `src/tools/offering-updater` | Tool 6 | none of its own |
| `src/tools/course-reoffer` | Tool 7 | none of its own |
| `src/reports` | The CSV report of each tool, in English, Spanish and Portuguese | none |
| `src/jobs` | Jobs of all tools: upload, preview, confirmation, progress, saving | `jobs_*` |
| `src/course-codes` | Finds a course in Brightspace by its code | none |
| `src/web` | The pages, made with [Brightspace UI](https://github.com/BrightspaceUI/) components | none |
| `src/database`, `src/shared` | Connection and small helpers | none |

`src/app.js` connects the modules and `src/config.js` reads the settings. LTI and API know nothing
about each other or about the tools.

## How a course code is found

Brightspace works with ids, so every code in a file has to be turned into one. After the upload, the app
asks Brightspace for each *different* code, one request per code:

    GET /d2l/api/lp/<version>/orgstructure/?exactOrgUnitCode=<code>

It keeps no list of courses of its own, so the answer is always current: a course made a minute ago is
found, and one that was deleted (archived) is not. The page shows how many codes are done and about how
much time is left. In a simulation with the app's rate limit, 5,000 codes took 2 to 5 minutes, depending
on how fast Brightspace answers.

- Two courses can have the same code in Brightspace. Such a code is refused, because the app cannot know
  which one is meant.
- Course Creator also looks up the new codes. A Source Course that exists already is skipped. The code of
  an archived course looks free.

## Offering Creator

| In the file | What happens |
|---|---|
| Template code exists | The offering is created in that template. Another name in the row is only a warning, and `DepartmentCode` is not used |
| Template code does not exist | The template is created first, in the department of the row. The row needs `TemplateName` and one `DepartmentCode` |
| Offering code exists | The row is left out, and the existing course is not changed |
| `DepartmentCode`, `SemesterCode` | Any type is accepted, because each site chooses its own, except courses, templates, sections, groups and the organization |
| `SemesterCode`, `StartDate`, `EndDate` empty | No semester, no date |
| `Active` empty | The offering is active |

Dates have one format, `yyyy-mm-dd-hh-mm`, in the time zone chosen at the upload. Rows that give one new
template two names or two departments are left out. When a template cannot be created, its offerings are
not started. After five refusals for lack of permission or unclear answers, the job starts nothing new.

## Offering Updater

An empty cell, like a missing column, leaves the value as it is. The check reads every offering and shows
the old and new values; an offering that already has them is not touched.

| In the file | What happens |
|---|---|
| `NewName`, `Active`, `StartDate`, `EndDate` | One update of the course. The other settings are read just before and sent back as they are. A date can be replaced, not removed |
| `SemesterCode` | One or more semesters, separated by `\|`. They replace all the semesters the offering is in. New ones are added before old ones are removed, so a refusal never leaves it without a semester |
| `HomepageOriginCode`, `NavbarOriginCode` | Copied from that offering with Brightspace's course copy, which also makes them the active ones, but **only if they are shared with the origin from a higher level**. Ones created inside the origin are copied, not activated, and duplicated by every copy |

Each of the three is a separate request, so an offering can be partly updated. The file with the rows to
correct then has only the parts that were not done, and never a copy without a clear outcome. The old
values can be downloaded as a file for a new job. A job starts nothing new after five problems in a row,
and ends while Brightspace is still copying; *Check copies now* asks how the copies ended.

## Course Re-offer

One row is one new offering, made with Brightspace's own re-offer. It goes into the course template of its
Source Course, so there is no column for the template or the department.

| In the file | What happens |
|---|---|
| Source Course is not in a course template | Its rows are left out, because Brightspace cannot re-offer it |
| Offering code exists | The row is left out, and the existing course is not changed |
| `SemesterCode`, `StartDate`, `EndDate`, `Active` | As in Offering Creator |

Brightspace makes the offering first and copies the content after that. The job ends when every
offering is created. *Check copies now* then finds each copy in the copy logs and asks for its status, so an
offering is only called ready when its content is there. When the answer to a re-offer is unclear, the job
looks for the new code instead of sending the request again. The dates of activities arrive as they are in the Source
Course. The service user needs the permissions *See Source Courses Tab*, *Can Re-offer Courses* and *Create
Course Offerings and Templates*. It also needs *Manage Outcomes* (under Learning Outcomes): without it,
copies on a real site skipped the learning outcomes and ended "with errors".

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
    npm run test:large        # 10,000 rows through four tools; takes several minutes

## Put it on Render and Neon

The tool needs an address before Brightspace can register it, so it starts without the Brightspace ids.

1. **Neon:** create a project in AWS US East 1 (N. Virginia), next to the Render service, and copy the
   *pooled* connection string.
2. **Key:** run `npm run make-key`. The result is `D2L_PRIVATE_KEY`. Keep it secret.
3. **Render:** New > Blueprint, choose this repository, and fill in the three values it asks for:
   `DATABASE_URL`, `LTI_PLATFORM_URL` (your Brightspace site) and `D2L_PRIVATE_KEY`.
4. **Brightspace, LTI Advantage:** register the tool with

   | Field | Value |
   |---|---|
   | Domain | `https://<host>` |
   | Redirect URL | `https://<host>/lti/launch` |
   | OpenID Connect Login URL | `https://<host>/lti/login` |
   | Target Link URI | `https://<host>/lti/launch` |
   | Keyset URL | `https://<host>/lti/keys` |

   Turn on *Send Institution Role*, so that administrators are recognized. Then make a deployment with
   *User Information* and *Org Unit Information*, and a link to `https://<host>/lti/launch`.
5. **Brightspace, OAuth 2.0:** register a *Client Credentials* app with the JWKS URL
   `https://<host>/d2l-api/jwks`, the scopes below and a service user.
6. **Render, Environment page of the service:** add `LTI_CLIENT_ID`, `LTI_DEPLOYMENT_ID` and
   `D2L_CLIENT_ID`.

Good to know:

- `render.yaml` asks for Render's free plan, for the first tests. It sleeps after 15 minutes without
  visits. A job that is running then waits, and goes on from its last saved step at the next visit. For
  large jobs, change `plan` to `0.5c-512mb`, the smallest paid plan.
- Large jobs take time, because Brightspace is asked gently. With 5,000 rows on a simulated Brightspace:
  Course Creator 7 minutes, Course Copy 7, Course Deployer about 15, Activity Dates about 30 with three
  activities per course. Most of Deployer's time goes into making each replica inactive and active again,
  because Brightspace refuses to deploy to an active course.
- A waiting page in Brightspace can ask `/health` until the app is awake and then open the launch link. That
  is why `/health`, and no other address, can be read from any site.
- Neon's free database sleeps when idle. `/health` does not use it, so the health check does not keep
  it awake. `/health/database` checks it on request.
- `D2L_API_ALLOWED_ROLES` is `Administrator` in `render.yaml`. The tools act as the service user, so
  whoever is let in can change every course that user can change.

## Scopes

A tool whose scopes are not in `D2L_SCOPE` stays gray on the home page. To add scopes, first add them to
the OAuth 2.0 app in Brightspace and then to `D2L_SCOPE`. In the other order Brightspace gives no token,
and no tool works until both agree.

| Needed for | Scopes |
|---|---|
| All tools: finding courses | `organizations:organization:read` |
| Course Creator | `orgunits:sourcecourses:write` |
| Course Re-offer | `orgunits:sourcecourses:write`, and `core:*:*` to follow the copies |
| Offering Creator | `orgunits:course:create` `orgunits:coursetemplate:create` |
| Offering Updater | `orgunits:course:read` `orgunits:course:update`, `core:*:*` for homepages and navigation bars, and `organizations:organization:create` `organizations:organization:delete` for semesters. Without the last two, only rows with a `SemesterCode` are left out |
| Course Copy | `core:*:*` |
| Course Deployer | `manageCourses:deploy:manage` `orgunits:course:read` `orgunits:course:update` `core:*:*` |
| Activity Dates | `dropbox:folders:read` `dropbox:folders:write` `quizzing:quizzes:read` `quizzing:quizzes:write` `discussions:forums:readonly` `discussions:topics:readonly` `discussions:topics:manage` |

`core:*:*` is [D2L's fallback](https://docs.valence.desire2learn.com/basic/oauth2.html) for routes
that have no scope of their own yet, such as course copy and the copy logs. The service user also
needs the matching permissions in Brightspace. To change semesters, its role needs *Can Create and Edit Org
Units* (under Org Unit Editor) at the Organization level: without it, Brightspace refuses the change with
HTTP 403. All routes the app uses are in
[docs/brightspace-api-endpoints.md](docs/brightspace-api-endpoints.md).
