'use strict';

// The launch context every module receives, and the middleware that restores it from an ltik.
// Other modules should only depend on this shape, never on ltijs types directly.

const ROLE = {
  instructor: /membership#(Instructor|ContentDeveloper|Mentor)$|membership\/Instructor#/,
  learner: /membership#Learner$|membership\/Learner#/,
  admin: /(institution\/person|system\/person)#Administrator$|membership#Administrator$/,
};

function hasRole(roles, pattern) {
  return roles.some(r => pattern.test(r));
}

// Brightspace adds its own claim when the deployment's "User Information" security setting is on.
const BRIGHTSPACE_CLAIM = 'http://www.brightspace.com';

function str(v) {
  return v === undefined || v === null || v === '' ? null : String(v);
}

function buildContext(launch) {
  const t = launch.idToken;
  const bs = launch.rawIdToken?.[BRIGHTSPACE_CLAIM] ?? {};
  const roles = [...(t.user.roles ?? [])];
  const ctx = t.launch.context ?? {};
  const resource = t.launch.resource ?? {};

  return Object.freeze({
    user: {
      id: t.user.id,
      name: t.user.name ?? ([t.user.givenName, t.user.familyName].filter(Boolean).join(' ') || null),
      givenName: t.user.givenName ?? null,
      familyName: t.user.familyName ?? null,
      email: t.user.email ?? null,
      roles,
      isInstructor: hasRole(roles, ROLE.instructor),
      isLearner: hasRole(roles, ROLE.learner),
      isAdmin: hasRole(roles, ROLE.admin),
    },
    // In Brightspace, course.id is the org unit id used by the REST APIs.
    course: {
      id: ctx.id ?? null,
      label: ctx.label ?? null,
      title: ctx.title ?? null,
      type: ctx.type ?? [],
    },
    resourceLink: {
      id: resource.id ?? null,
      title: resource.title ?? null,
    },
    platform: {
      id: t.platform.id,
      url: t.platform.url,
      clientId: t.platform.clientId,
      deploymentId: t.platform.deploymentId,
      name: t.platform.name ?? null,
      productFamilyCode: t.platform.productFamilyCode ?? null,
    },
    launch: {
      type: t.launch.type,
      target: t.launch.target ?? null,
      custom: t.launch.custom ?? {},
      locale: t.launch.presentation?.locale ?? null,
      returnUrl: t.launch.presentation?.returnUrl ?? null,
      documentTarget: t.launch.presentation?.documentTarget ?? null,
    },
    // Brightspace ids for its REST APIs. null when the deployment does not share user information.
    brightspace: {
      userId: str(bs.user_id),
      username: str(bs.username),
      orgDefinedId: str(bs.org_defined_id),
      tenantId: str(bs.tenant_id),
    },
    services: {
      namesAndRoles: t.services.namesAndRoles.available,
      assignmentAndGrades: t.services.assignmentAndGrades.available,
      deepLinking: t.services.deepLinking.available,
    },
  });
}


function readLtik(req) {
  const auth = req.get('authorization') ?? '';
  const match = /^Bearer\s+(\S+)$/i.exec(auth);
  if (match) return match[1];
  if (typeof req.query.ltik === 'string' && req.query.ltik !== '') return req.query.ltik;
  return null;
}

function requireLaunch(provider, isAllowedDeployment = () => true) {
  return async function ltiSession(req, res, next) {
    const ltik = readLtik(req);
    if (!ltik) return res.status(401).json({ error: 'missing_ltik' });
    try {
      const launch = await provider.getLaunchContext(ltik);
      if (!isAllowedDeployment(launch.idToken.platform.deploymentId)) throw new Error('deployment');
      req.ltik = ltik;
      req.lti = buildContext(launch);
      // Full ltijs context, for LTI services: req.ltiLaunch.grading, .namesAndRoles, .deepLinking
      req.ltiLaunch = launch;
      next();
    } catch {
      res.status(401).json({ error: 'invalid_or_expired_ltik' });
    }
  };
}

module.exports = { buildContext, requireLaunch };
