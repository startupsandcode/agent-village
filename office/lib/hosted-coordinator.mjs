import { adaptive, buildSite, priorFindings, revisedSite } from './axiom-adaptive.mjs';
import { guardReview } from './axiom-guard.mjs';
import { randomUUID } from 'node:crypto';
import { isArchived, requireActiveProject, archiveBlocked, runningProjectStatuses } from './project-lifecycle.mjs';
import { artifactDigest, renderArtifact, verifyStaticSite } from './static-site.mjs';
import { MAYA, PLAN, SAM, REVISION, QUINN, validPlan, validReview, validText } from './project-roles.mjs';

const REQUEST_ID = /^[A-Za-z0-9_-]{8,80}$/;
const MAX_PROJECTS = 20;
const MAX_CALLS = 80;
const MAX_QUESTION_RETRIES = 80;
const MAX_RESERVED_MICROS = 100_000_000; // $100 per owner/month, deliberately above default-model estimate
const RESERVED_CALL_MICROS = 1_000_000; // $1 pessimistic allowance per call, not a provider bill
const STALE_MS = 90_000;

function event(project, agent, type, message, usage) {
  project.events.push({ at: new Date().toISOString(), agent, type, message: String(message).slice(0, 1200), ...(usage ? { usage } : {}) });
}
function canRetryReview(project) {
  return !isArchived(project) && project.status === 'blocked' && (project.reviewRetryCount ?? 0) < 1 &&
    project.events?.at(-1)?.agent === 'Quinn' && project.events.at(-1).type === 'error' &&
    typeof project.files?.html === 'string' && typeof project.files?.css === 'string' && project.artifact?.sha256 &&
    artifactDigest(project.files.html, project.files.css) === project.artifact.sha256;
}
function canRevise(project) {
  const latest = project.events?.at(-1);
  return !isArchived(project) && project.status === 'changes_requested' && (project.revisionCount ?? 0) < 1 && (project.revisionAttemptCount ?? 0) < 2 &&
    typeof project.files?.html === 'string' && typeof project.files?.css === 'string' && project.artifact?.sha256 &&
    artifactDigest(project.files.html, project.files.css) === project.artifact.sha256 &&
    (latest?.agent === 'Quinn' && latest.type === 'blocked' || latest?.agent === 'Sam' && latest.type === 'error');
}
function canRetryQuestion(project) {
  if (isArchived(project)) return false;
  if ((project.clarifyRequestIds?.length ?? (project.clarifyRequestId ? 1 : 0)) >= MAX_QUESTION_RETRIES) return false;
  if (project.status === 'question_error') return true;
  const latest = project.events?.at(-1);
  return project.status === 'blocked' && !project.answer && !project.plan &&
    latest?.agent === 'Maya' && latest.type === 'error' && latest.message === 'Maya returned an invalid question';
}
function visible(record) {
  const { files, ...project } = record.snapshot;
  return { ...project, archiveAvailable: !isArchived(project) && !archiveBlocked(project), retryReviewAvailable: Boolean(canRetryReview(record.snapshot)), revisionAvailable: Boolean(canRevise(record.snapshot)),
    retryQuestionAvailable: Boolean(canRetryQuestion(record.snapshot)), version: record.version };
}
function requireRequestId(value) { if (typeof value !== 'string' || !REQUEST_ID.test(value)) throw new Error('Request ID required'); }
function requireProject(record) { if (!record) throw new Error('Project not found'); return record; }

export function createHostedCoordinator({ access, budget, provider, usage = null, domain = null, now = Date.now }) {
  if (!access || !budget || !provider) throw new Error('Hosted coordinator dependencies required');
  async function read(cookie, id) {
    const record = requireProject(await access.read(cookie, id));
    const project = record.snapshot;
    if (project.files && artifactDigest(project.files.html, project.files.css) !== project.artifact?.sha256) {
      const changed = structuredClone(project);
      changed.status = 'blocked'; changed.files = null; changed.artifact = null;
      event(changed, 'System', 'error', 'Stored artifact receipt failed verification.');
      return visible(await access.update(cookie, { id, expectedVersion: record.version, snapshot: changed }) || requireProject(await access.read(cookie, id)));
    }
    if (runningProjectStatuses.has(project.status) && now() - Date.parse(project.stageStartedAt) > STALE_MS) {
      const stale = structuredClone(project); stale.status = 'interrupted';
      event(stale, 'System', 'error', 'A hosted request stopped before it recorded a result. Inspect before starting another project.');
      return visible(await access.update(cookie, { id, expectedVersion: record.version, snapshot: stale }) || requireProject(await access.read(cookie, id)));
    }
    return visible(record);
  }
  async function reserve(cookie, id, kind) {
    const ok = await budget.reserve(cookie, { id, kind, month: new Date(now()).toISOString().slice(0, 7), maxProjects: MAX_PROJECTS, maxCalls: MAX_CALLS,
      maxReservedMicros: MAX_RESERVED_MICROS, reservedMicros: kind === 'project' ? 0 : RESERVED_CALL_MICROS });
    if (!ok) throw new Error('Monthly project or provider budget reached');
  }
  async function finish(cookie, id, expectedVersion, makeResult) {
    const fresh = requireProject(await access.read(cookie, id));
    if (fresh.version !== expectedVersion || fresh.snapshot.status === 'cancelled') return visible(fresh);
    const next = structuredClone(fresh.snapshot);
    makeResult(next);
    const saved = await access.update(cookie, { id, expectedVersion, snapshot: next });
    return visible(saved || requireProject(await access.read(cookie, id)));
  }
  async function generate(cookie, id, expectedVersion, system, input, done, agent, callId, failureStatus = 'blocked') {
    const controller = new AbortController();
    // Cancellation is durable across function instances. Polling aborts an in-flight call best-effort.
    let polling = false;
    const timer = setInterval(() => {
      if (polling) return;
      polling = true;
      access.read(cookie, id).then(record => {
        if (record?.snapshot.status === 'cancelled') controller.abort();
      }).catch(() => controller.abort()).finally(() => { polling = false; });
    }, 2000);
    timer.unref?.();
    let reply, failure, began = false;
    try {
      if (usage) {
        await usage.begin(cookie, { callId, projectId: id, agent, provider: provider.name, model: provider.model,
          month: new Date(now()).toISOString().slice(0, 7) });
        began = true;
      }
      reply = await provider.generate(adaptive({ system, input: JSON.stringify(input), signal: controller.signal,
        ...(agent === 'Quinn' ? { format: 'review' } : {}) }));
    } catch (error) { failure = error; }
    try {
      if (began) await usage.complete(cookie, callId, provider.name, provider.model, reply?.usage ?? failure?.usage);
      try {
        if (failure) throw failure;
        return await finish(cookie, id, expectedVersion, project => done(project, reply));
      } catch (error) {
        return await finish(cookie, id, expectedVersion, project => {
          project.status = failureStatus;
          event(project, agent, 'error', provider.redact?.(error.message) ?? 'Provider request failed');
        });
      }
    } finally { clearInterval(timer); }
  }
  async function advance(cookie, id, requestId, from, to, agent, message, kind, prepare = () => {}, budgetId = id, eligible = () => true) {
    requireRequestId(requestId);
    const record = requireProject(await access.read(cookie, id));
    const project = record.snapshot;
    requireActiveProject(project);
    if (project[`${kind}RequestId`] === requestId) return { duplicate: true, record };
    if (project.status !== from || !eligible(project)) throw new Error('Action not expected');
    // Reserve against the exact version used for the stage transition.
    await reserve(cookie, typeof budgetId === 'function' ? budgetId(record) : budgetId, kind);
    const next = structuredClone(project);
    next.status = to; next.stageStartedAt = new Date(now()).toISOString(); next[`${kind}RequestId`] = requestId;
    prepare(next, project);
    event(next, agent, 'start', message);
    const saved = await access.update(cookie, { id, expectedVersion: record.version, snapshot: next });
    if (!saved) return { duplicate: true, record: requireProject(await access.read(cookie, id)) };
    return { duplicate: false, record: saved };
  }
  async function setArchived(cookie, id, expectedVersion, archived) {
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw new Error('Invalid project version');
    const record = requireProject(await access.read(cookie, id));
    if (record.version !== expectedVersion) throw new Error('Project changed; refresh and try again');
    if (isArchived(record.snapshot) === archived) return visible(record);
    if (archiveBlocked(record.snapshot)) throw new Error('Project is busy; wait for work or inspect publishing first');
    const next = structuredClone(record.snapshot);
    if (archived) next.archivedAt = new Date(now()).toISOString();
    else delete next.archivedAt;
    const saved = await access.update(cookie, { id, expectedVersion, snapshot: next });
    if (!saved) throw new Error('Project changed; refresh and try again');
    return visible(saved);
  }
  return {
    list(cookie, offset = 0, archived = false) { return access.list(cookie, { offset, archived }); },
    async archive(cookie, id, expectedVersion) { return setArchived(cookie, id, expectedVersion, true); },
    async restore(cookie, id, expectedVersion) { return setArchived(cookie, id, expectedVersion, false); },
    read,
    async start(cookie, goal, requestId) {
      requireRequestId(requestId);
      if (!validText(goal) || provider.containsSecret?.(goal)) throw new Error('Goal invalid or contains a provider key');
      const id = randomUUID();
      const domainProfile = domain ? await domain.read(cookie) : { audience: '', expertise: '', rules: '' };
      await reserve(cookie, requestId, 'project');
      const project = { id, goal: goal.trim(), domainProfile, answer: null, plan: null, artifact: null, files: null, status: 'clarifying', events: [], createdAt: new Date(now()).toISOString(), stageStartedAt: new Date(now()).toISOString(), createRequestId: requestId };
      if (Object.values(domainProfile).some(Boolean)) event(project, 'System', 'context', 'Saved domain answers attached to Maya, Sam, and Quinn for this project');
      event(project, 'Maya', 'start', 'Reading the project goal');
      const stored = await access.create(cookie, { id, requestId, snapshot: project });
      return visible(stored);
    },
    async clarify(cookie, id) {
      const current = await read(cookie, id);
      requireActiveProject(current);
      if (current.status !== 'clarifying' || current.clarifyRunId) return current;
      // Charge the month in which a provider call actually starts, not the
      // month in which a user created a project that might wait overnight.
      await reserve(cookie, id, 'clarify');
      const record = requireProject(await access.read(cookie, id));
      requireActiveProject(record.snapshot);
      if (record.snapshot.status !== 'clarifying' || record.snapshot.clarifyRunId) return visible(record);
      const next = structuredClone(record.snapshot);
      next.clarifyRunId = randomUUID(); next.stageStartedAt = new Date(now()).toISOString();
      const claimed = await access.update(cookie, { id, expectedVersion: record.version, snapshot: next });
      if (!claimed) return visible(requireProject(await access.read(cookie, id)));
      return generate(cookie, id, claimed.version, MAYA, { goal: next.goal, domainProfile: next.domainProfile }, (updated, reply) => {
        if (!validText(reply.result?.question, 300)) throw new Error('Maya returned an invalid question');
        updated.status = 'needs_answer'; event(updated, 'Maya', 'question', reply.result.question, reply.usage);
      }, 'Maya', `${id}:clarify:${next.clarifyRunId}`, 'question_error');
    },
    async retryQuestion(cookie, id, requestId) {
      requireRequestId(requestId);
      const record = requireProject(await access.read(cookie, id));
      requireActiveProject(record.snapshot);
      if (record.snapshot.clarifyRequestId === requestId || record.snapshot.clarifyRequestIds?.includes(requestId)) return visible(record);
      if (!canRetryQuestion(record.snapshot)) throw new Error('Action not expected');
      const step = await advance(cookie, id, requestId, record.snapshot.status, 'clarifying', 'Maya',
        'Retrying the question for this saved project', 'clarify',
        (next, prior) => {
          const ids = new Set(prior.clarifyRequestIds ?? []);
          if (prior.clarifyRequestId) ids.add(prior.clarifyRequestId);
          next.clarifyRunId = randomUUID(); next.clarifyRequestIds = [...ids, requestId];
        },
        current => `${id}-${current.version}`, canRetryQuestion);
      if (step.duplicate) return visible(step.record);
      const current = step.record.snapshot;
      return generate(cookie, id, step.record.version, MAYA, { goal: current.goal, domainProfile: current.domainProfile }, (updated, reply) => {
        if (!validText(reply.result?.question, 300)) throw new Error('Maya returned an invalid question');
        updated.status = 'needs_answer'; event(updated, 'Maya', 'question', reply.result.question, reply.usage);
      }, 'Maya', `${id}:clarify:${current.clarifyRunId}`, 'question_error');
    },
    async create(cookie, goal, requestId) {
      const started = await this.start(cookie, goal, requestId);
      return started.status === 'clarifying' ? this.clarify(cookie, started.id) : started;
    },
    async answer(cookie, id, answer, requestId) {
      if (!validText(answer) || provider.containsSecret?.(answer)) throw new Error('Answer invalid or contains a provider key');
      const step = await advance(cookie, id, requestId, 'needs_answer', 'planning', 'Maya', 'Planning from the answer', 'answer', next => {
        next.answer = answer.trim(); event(next, 'User', 'answer', next.answer);
      });
      if (step.duplicate) return visible(step.record);
      const current = step.record.snapshot;
      return generate(cookie, id, step.record.version, PLAN, { goal: current.goal, answer, domainProfile: current.domainProfile }, (next, reply) => {
        if (!validPlan(reply.result)) throw new Error('Maya returned an invalid plan');
        next.plan = reply.result; next.status = 'ready';
        event(next, 'Maya', 'decision', next.plan.decision, reply.usage); event(next, 'Maya', 'plan', next.plan.summary);
      }, 'Maya', `${id}:answer:${requestId}`);
    },
    async build(cookie, id, requestId) {
      const step = await advance(cookie, id, requestId, 'ready', 'building', 'Sam', 'Creating a bounded static website', 'build');
      if (step.duplicate) return visible(step.record);
      const current = step.record.snapshot;
      return generate(cookie, id, step.record.version, SAM, { goal: current.goal, answer: current.answer, plan: current.plan, domainProfile: current.domainProfile }, (next, reply) => {
        const artifact = renderArtifact(buildSite(reply.result));
        next.files = { html: artifact.html, css: artifact.css };
        next.artifact = { axiomPolicy: 'v4-adaptive', sha256: artifact.sha256, checks: artifact.checks };
        next.status = 'awaiting_review';
        event(next, 'Sam', 'result', `Created index.html and styles.css; SHA-256 ${artifact.sha256}`, reply.usage);
      }, 'Sam', `${id}:build:${requestId}`);
    },
    async revise(cookie, id, requestId) {
      requireRequestId(requestId);
      const step = await advance(cookie, id, requestId, 'changes_requested', 'revising', 'Sam',
        'Correcting the rejected site against Quinn’s findings', 'revise',
        next => { next.revisionAttemptCount = (next.revisionAttemptCount ?? 0) + 1; },
        current => `${id}-revision-attempt-${(current.snapshot.revisionAttemptCount ?? 0) + 1}`, canRevise);
      if (step.duplicate) return visible(step.record);
      const current = step.record.snapshot;
      const latestReview = [...current.events].reverse().find(entry => entry.agent === 'Quinn' && entry.type === 'blocked');
      if (!current.files || artifactDigest(current.files.html, current.files.css) !== current.artifact?.sha256) throw new Error('Artifact receipt invalid');
      return generate(cookie, id, step.record.version, REVISION, { goal: current.goal, answer: current.answer, plan: current.plan,
        domainProfile: current.domainProfile, reviewSummary: latestReview?.message ?? '', findings: latestReview?.findings ?? [],
        currentHtml: current.files.html, currentCss: current.files.css }, (next, reply) => {
        if (!next.files || artifactDigest(next.files.html, next.files.css) !== next.artifact?.sha256) throw new Error('Artifact receipt invalid');
        const artifact = renderArtifact(revisedSite(reply.result, next.files, { goal: current.goal, answer: current.answer, plan: current.plan, domainProfile: current.domainProfile, findings: latestReview?.findings, reviewSummary: latestReview?.message }));
        next.files = { html: artifact.html, css: artifact.css };
        next.artifact = { axiomPolicy: 'v4-adaptive', sha256: artifact.sha256, checks: artifact.checks, previousSha256: next.artifact.sha256 };
        next.revisionCount = 1;
        next.status = 'awaiting_review';
        event(next, 'Sam', 'result', `Created a revised static site; SHA-256 ${artifact.sha256}`, reply.usage);
      }, 'Sam', `${id}:revise:${requestId}`, 'changes_requested');
    },
    async review(cookie, id, requestId) {
      const before = await read(cookie, id);
      const retry = before.retryReviewAvailable;
      if (before.status === 'blocked' && !retry) throw new Error('Action not expected');
      const step = await advance(cookie, id, requestId, retry ? 'blocked' : 'awaiting_review', 'reviewing', 'Quinn',
        retry ? 'Retrying review of the same generated files' : 'Reviewing the exact generated files', 'review',
        next => { if (retry) next.reviewRetryCount = (next.reviewRetryCount ?? 0) + 1; },
        retry ? `${id}-review-retry-1` : before.revisionCount ? `${id}-revision-review-1` : id, retry ? canRetryReview : () => true);
      if (step.duplicate) return visible(step.record);
      const current = step.record.snapshot;
      if (!current.files || artifactDigest(current.files.html, current.files.css) !== current.artifact?.sha256) throw new Error('Artifact receipt invalid');
      return generate(cookie, id, step.record.version, QUINN, { goal: current.goal, answer: current.answer, plan: current.plan, domainProfile: current.domainProfile,
        priorFindings: priorFindings(current), ...current.files, sha256: current.artifact.sha256 }, (next, reply) => {
        if (!validReview(reply.result)) throw new Error('Quinn returned an invalid review');
        if (artifactDigest(next.files.html, next.files.css) !== next.artifact.sha256) throw new Error('Artifact receipt invalid');
        const verdict = guardReview(next, next.files, reply.result);
        next.status = verdict.approved ? 'reviewed' : 'changes_requested';
        event(next, 'Quinn', verdict.approved ? 'review' : 'blocked', verdict.summary, reply.usage);
        Object.assign(next.events.at(-1), { reviewedSha256: next.artifact.sha256,
          findings: verdict.findings, axiom: verdict.axiom });
      }, 'Quinn', `${id}:review:${requestId}`);
    },
    async cancel(cookie, id) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const record = requireProject(await access.read(cookie, id));
        requireActiveProject(record.snapshot);
        if (record.snapshot.status === 'cancelled') return visible(record);
        if (!runningProjectStatuses.has(record.snapshot.status)) throw new Error('Cancellation not expected');
        const next = structuredClone(record.snapshot); next.status = 'cancelled';
        event(next, 'User', 'cancelled', 'Cancelled this stage. An in-flight provider request may still incur usage.');
        const saved = await access.update(cookie, { id, expectedVersion: record.version, snapshot: next });
        if (saved) return visible(saved);
      }
      throw new Error('Project changed during cancellation');
    },
    async artifact(cookie, id, name) {
      if (!['index.html', 'styles.css'].includes(name)) throw new Error('Artifact not found');
      const record = requireProject(await access.read(cookie, id));
      const { artifact, files, status } = record.snapshot;
      if (!['reviewed', 'changes_requested', 'awaiting_review', 'reviewing', 'blocked'].includes(status) || !files || artifactDigest(files.html, files.css) !== artifact?.sha256) throw new Error('Artifact not found');
      verifyStaticSite(files.html, files.css);
      return { content: files[name === 'index.html' ? 'html' : 'css'], sha256: artifact.sha256 };
    },
  };
}
