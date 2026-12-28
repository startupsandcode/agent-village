import { adaptive, buildSite, priorFindings, revisedSite } from '../office/lib/axiom-adaptive.mjs';
import { guardReview } from '../office/lib/axiom-guard.mjs';
import { randomUUID } from 'node:crypto';
import { isArchived, requireActiveProject, archiveBlocked } from '../office/lib/project-lifecycle.mjs';
import { readPreviewPublish } from './publish-state.mjs';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactDigest, renderArtifact, verifyStaticSite } from './artifact.mjs';
import { MAYA, PLAN, SAM, REVISION, QUINN, validText, validPlan, validReview } from '../office/lib/project-roles.mjs';
import { readDomainProfile } from './domain.mjs';
import { usageReceipt } from '../office/lib/usage.mjs';

function publicProject(project) {
  const { goal, answer, plan, status, events, id, createdAt, artifact, domainProfile } = project;
  return { id, goal, answer, plan, status, events, createdAt, artifact, domainProfile,
    revisionCount: project.revisionCount ?? 0, version: project.version ?? 0, archivedAt: project.archivedAt ?? null, archiveAvailable: !isArchived(project) && !archiveBlocked(project),
    revisionAttemptCount: project.revisionAttemptCount ?? 0, reviewAttemptCount: project.reviewAttemptCount ?? 0,
    revisionAvailable: !isArchived(project) && status === 'changes_requested' && !!artifact && (project.revisionCount ?? 0) < 1 && (project.revisionAttemptCount ?? 0) < 2,
    reviewAvailable: !isArchived(project) && status === 'awaiting_review' && (project.reviewAttemptCount ?? 0) < 2 };
}

export class VillageEngine {
  constructor({ root = new URL('./.workspaces/', import.meta.url), provider, prepareHandoff = adaptive, now = () => new Date().toISOString() }) {
    this.root = resolve(root instanceof URL ? fileURLToPath(root) : root);
    this.provider = provider;
    this.prepareHandoff = prepareHandoff;
    this.now = now;
    this.projects = new Map();
    this.running = new Map();
    this.saves = new Map();
    this.creates = new Map();
    this.lifecycle = new Set();
    this.publishing = new Set();
  }
  async save(project) {
    project.version = (project.version ?? 0) + 1;
    const previous = this.saves.get(project.id) ?? Promise.resolve();
    const current = previous.then(async () => {
      const dir = join(this.root, project.id);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await this.checkedWorkspace(project.id);
      const temp = join(dir, `state-${randomUUID()}.tmp`);
      await writeFile(temp, JSON.stringify(project), { mode: 0o600 });
      await rename(temp, join(dir, 'state.json'));
    });
    this.saves.set(project.id, current);
    try { await current; }
    finally { if (this.saves.get(project.id) === current) this.saves.delete(project.id); }
  }
  async checkedWorkspace(id) {
    const dir = join(this.root, id);
    const [rootPath, dirPath, details] = await Promise.all([realpath(this.root), realpath(dir), lstat(dir)]);
    if (details.isSymbolicLink() || !details.isDirectory() || dirPath !== join(rootPath, id)) throw new Error('Workspace path invalid');
    return dir;
  }
  event(project, agent, type, message, extra = {}) {
    const safe = this.provider.redact?.(message) ?? String(message);
    project.events.push({ at: this.now(), agent, type, message: safe.slice(0, 1200), ...extra });
  }
  async runProvider(project, agent, callId, args) {
    const providerName = this.provider.redact?.(this.provider.name ?? 'mock') ?? (this.provider.name ?? 'mock');
    const modelName = this.provider.redact?.(this.provider.model ?? 'unknown') ?? (this.provider.model ?? 'unknown');
    const record = { at: this.now(), agent, type: 'usage', message: 'Provider call started; usage pending', callId,
      ...usageReceipt(providerName, modelName, null), state: 'pending' };
    project.events.push(record);
    await this.save(project);
    let reply, failure;
    try { reply = await this.provider.generate(this.prepareHandoff(args)); }
    catch (error) { failure = error; }
    Object.assign(record, usageReceipt(providerName, modelName, reply?.usage ?? failure?.usage));
    record.message = record.state === 'measured' ? 'Provider reported token usage; API cost is an estimate' : 'Provider did not report tokens; charges may still apply';
    await this.save(project);
    if (failure) throw failure;
    return reply;
  }
  async recordPublish(id, service, receipt) {
    const project = await this.getInternal(id);
    if (project.status !== 'reviewed' || project.artifact?.sha256 !== receipt.artifactSha256) throw new Error('Reviewed receipt changed before publishing');
    const receiptId = service === 'github' ? receipt.commitSha : receipt.deploymentId;
    if (project.events.some(event => event.type === 'publish' && event.receiptId === receiptId)) return publicProject(project);
    this.event(project, 'System', 'publish', service === 'github'
      ? `Published reviewed files to ${receipt.repository} branch ${receipt.branch} at commit ${receipt.commitSha}`
      : `Submitted reviewed files to Vercel Preview ${receipt.team}/${receipt.project}; deployment ${receipt.deploymentId} is ${receipt.state}`, { receiptId, url: receipt.url });
    await this.save(project);
    return publicProject(project);
  }
  async create(goal, requestId) {
    if (!validText(goal) || !/^[A-Za-z0-9_-]{8,80}$/.test(requestId ?? '')) throw new Error('Goal and request ID required');
    if (this.provider.containsSecret?.(goal)) throw new Error('Do not put an API key in chat');
    if (this.creates.has(requestId)) return this.creates.get(requestId);
    const pending = this.createOnce(goal, requestId);
    this.creates.set(requestId, pending);
    try { return await pending; }
    finally { if (this.creates.get(requestId) === pending) this.creates.delete(requestId); }
  }
  async createOnce(goal, requestId) {
    const existing = [...this.projects.values()].find(item => item.requestId === requestId);
    if (existing) return publicProject(existing);
    let directories = [];
    try { directories = await readdir(this.root, { withFileTypes: true }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const entry of directories) {
      if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/.test(entry.name)) continue;
      let stored;
      try { stored = JSON.parse(await readFile(join(this.root, entry.name, 'state.json'), 'utf8')); }
      catch { continue; }
      if (stored.requestId === requestId) return publicProject(await this.getInternal(entry.name));
    }
    const domainProfile = await readDomainProfile(this.root);
    if (Object.values(domainProfile).some(value => this.provider.containsSecret?.(value))) throw new Error('Do not put an API key in domain answers');
    const project = { id: randomUUID(), requestId, goal: goal.trim(), answer: null, plan: null, status: 'clarifying', events: [], createdAt: this.now(), artifact: null, domainProfile,
      revisionCount: 0, revisionAttemptCount: 0, reviewAttemptCount: 0 };
    this.projects.set(project.id, project);
    if (Object.values(domainProfile).some(Boolean)) this.event(project, 'System', 'context', 'Saved domain answers attached to Maya, Sam, and Quinn for this project');
    this.event(project, 'Maya', 'start', 'Reading the project goal');
    await this.save(project);
    try {
      const { result, usage } = await this.runProvider(project, 'Maya', `clarify:${requestId}`, { system: MAYA, input: JSON.stringify({ goal, domainProfile }), signal: undefined });
      if (!validText(result.question, 300)) throw new Error('Maya returned an invalid question');
      project.status = 'needs_answer';
      this.event(project, 'Maya', 'question', result.question, { usage });
    } catch (error) {
      project.status = 'blocked';
      this.event(project, 'Maya', 'error', error.message);
    }
    await this.save(project);
    return publicProject(project);
  }
  async answer(id, answer, requestId) {
    const project = await this.getInternal(id);
    this.requireWorkAllowed(project);
    if (project.answerRequestId === requestId && requestId) return publicProject(project);
    if (project.status !== 'needs_answer' || !validText(answer) || !/^[A-Za-z0-9_-]{8,80}$/.test(requestId ?? '')) throw new Error('Answer not expected');
    if (this.provider.containsSecret?.(answer)) throw new Error('Do not put an API key in chat');
    project.answer = answer.trim(); project.answerRequestId = requestId; project.status = 'planning';
    this.event(project, 'User', 'answer', project.answer);
    await this.save(project);
    try {
      const { result, usage } = await this.runProvider(project, 'Maya', `answer:${requestId}`, { system: PLAN, input: JSON.stringify({ goal: project.goal, answer: project.answer, domainProfile: project.domainProfile }) });
      if (!validPlan(result)) throw new Error('Maya returned an invalid plan');
      project.plan = { summary: result.summary, audience: result.audience,
        acceptance: [...result.acceptance], decision: result.decision };
      project.status = 'ready';
      this.event(project, 'Maya', 'decision', result.decision, { usage });
      this.event(project, 'Maya', 'plan', result.summary);
    } catch (error) { project.status = 'blocked'; this.event(project, 'Maya', 'error', error.message); }
    await this.save(project);
    return publicProject(project);
  }
  async build(id, requestId) {
    const project = await this.getInternal(id);
    this.requireWorkAllowed(project);
    if (project.buildRequestId === requestId && requestId) return publicProject(project);
    if (project.status !== 'ready' || !/^[A-Za-z0-9_-]{8,80}$/.test(requestId ?? '')) throw new Error('Build not expected');
    project.buildRequestId = requestId; project.status = 'building';
    this.event(project, 'Sam', 'start', 'Creating a bounded static website');
    const controller = new AbortController();
    this.running.set(id, { controller, promise: null });
    try { await this.save(project); }
    catch (error) {
      this.running.delete(id);
      project.status = 'blocked';
      this.event(project, 'System', 'error', 'Could not persist the build start.');
      throw error;
    }
    if (controller.signal.aborted || project.status !== 'building') { this.running.delete(id); return publicProject(project); }
    const promise = this.runBuild(project, controller).catch(() => {
      project.status = 'blocked';
      this.event(project, 'System', 'error', 'Could not persist the build result.');
    });
    this.running.set(id, { controller, promise });
    promise.finally(() => { if (this.running.get(id)?.promise === promise) this.running.delete(id); });
    return publicProject(project);
  }
  async revise(id, requestId) {
    const project = await this.getInternal(id);
    this.requireWorkAllowed(project);
    if (project.revisionRequestId === requestId && requestId) return publicProject(project);
    if (project.status !== 'changes_requested' || (project.revisionCount ?? 0) >= 1 || (project.revisionAttemptCount ?? 0) >= 2 ||
        !/^[A-Za-z0-9_-]{8,80}$/.test(requestId ?? '')) throw new Error('Action not expected');
    const previous = await this.verifyArtifact(project);
    this.requireWorkAllowed(project);
    if (!previous || !project.artifact) throw new Error('Artifact receipt invalid');
    const rejectedReview = [...project.events].reverse().find(event => event.agent === 'Quinn' && event.type === 'blocked');
    const findings = rejectedReview?.findings ?? [];
    project.revisionRequestId = requestId;
    project.revisionAttemptCount = (project.revisionAttemptCount ?? 0) + 1;
    project.status = 'revising';
    this.event(project, 'Sam', 'start', 'Revising the rejected site against Quinn’s findings');
    const oldSha = project.artifact.sha256;
    const oldArtifact = structuredClone(project.artifact);
    await this.save(project);
    if (project.status !== 'revising') return publicProject(project);
    const controller = new AbortController();
    const promise = this.runRevision(project, controller, { previous, findings, reviewSummary: rejectedReview?.message ?? '', oldSha, oldArtifact }).catch(() => {
      if (!controller.signal.aborted && project.status === 'revising') {
        project.status = 'changes_requested';
        this.event(project, 'Sam', 'error', 'Could not persist the revised site.');
      }
    });
    this.running.set(id, { controller, promise });
    promise.finally(() => { if (this.running.get(id)?.promise === promise) this.running.delete(id); });
    return publicProject(project);
  }
  async runRevision(project, controller, { previous, findings, reviewSummary, oldSha, oldArtifact }) {
    let committed = false;
    try {
      const { result, usage } = await this.runProvider(project, 'Sam', `revise:${project.revisionRequestId}`, {
        system: REVISION, input: JSON.stringify({ goal: project.goal, answer: project.answer, plan: project.plan, domainProfile: project.domainProfile,
          reviewSummary, findings, currentHtml: previous.html.toString('utf8'), currentCss: previous.css.toString('utf8') }), signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const artifact = renderArtifact(revisedSite(result, previous, { goal: project.goal, answer: project.answer, plan: project.plan, domainProfile: project.domainProfile, findings, reviewSummary }));
      if (controller.signal.aborted) return;
      const current = await this.verifyArtifact(project);
      if (controller.signal.aborted) return;
      if (!current || project.artifact?.sha256 !== oldSha) throw new Error('Artifact changed before revision');
      const revisionId = randomUUID();
      const dir = join(this.root, project.id, 'revisions', revisionId);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(join(dir, 'index.html'), artifact.html, { flag: 'wx', mode: 0o600 });
      if (controller.signal.aborted) return;
      await writeFile(join(dir, 'styles.css'), artifact.css, { flag: 'wx', mode: 0o600 });
      if (controller.signal.aborted) return;
      const html = await readFile(join(dir, 'index.html'), 'utf8');
      const css = await readFile(join(dir, 'styles.css'), 'utf8');
      if (artifactDigest(html, css) !== artifact.sha256) throw new Error('Revised artifact changed before review');
      const checks = verifyStaticSite(html, css);
      project.artifact = { axiomPolicy: 'v4-adaptive', sha256: artifact.sha256, previousSha256: oldSha, revisionId, url: `/artifact/${project.id}/revisions/${revisionId}/index.html`, checks };
      project.revisionCount = 1;
      project.status = 'awaiting_review';
      this.event(project, 'Sam', 'result', `Created a revised index.html and styles.css; SHA-256 ${artifact.sha256}`, { usage, checks });
      await this.save(project);
      committed = true;
    } catch (error) {
      if (!controller.signal.aborted && project.status !== 'cancelled') {
        if (!committed) { project.artifact = oldArtifact; project.revisionCount = 0; }
        project.status = 'changes_requested';
        this.event(project, 'Sam', 'error', error.message);
      }
    } finally { await this.save(project); }
  }
  async review(id, requestId) {
    const project = await this.getInternal(id);
    this.requireWorkAllowed(project);
    if (project.reviewRequestId === requestId && requestId) return publicProject(project);
    if (project.status !== 'awaiting_review' || (project.reviewAttemptCount ?? 0) >= 2 || !/^[A-Za-z0-9_-]{8,80}$/.test(requestId ?? '')) throw new Error('Action not expected');
    const files = await this.verifyArtifact(project);
    this.requireWorkAllowed(project);
    if (!files || !project.artifact) throw new Error('Artifact receipt invalid');
    const sha = project.artifact.sha256;
    project.reviewRequestId = requestId;
    project.reviewAttemptCount = (project.reviewAttemptCount ?? 0) + 1;
    project.status = 'reviewing';
    this.event(project, 'Quinn', 'start', `Reviewing the revised files at SHA-256 ${sha}`);
    await this.save(project);
    if (project.status !== 'reviewing') return publicProject(project);
    const controller = new AbortController();
    const promise = this.runManualReview(project, controller, files, sha, requestId);
    this.running.set(id, { controller, promise });
    try { await promise; return publicProject(project); }
    finally { if (this.running.get(id)?.promise === promise) this.running.delete(id); }
  }
  async runManualReview(project, controller, files, sha, requestId) {
    try {
      const result = await this.runProvider(project, 'Quinn', `review:${requestId}`, {
        system: QUINN, input: JSON.stringify({ goal: project.goal, answer: project.answer, plan: project.plan, domainProfile: project.domainProfile,
          priorFindings: priorFindings(project), html: files.html.toString('utf8'), css: files.css.toString('utf8'), sha256: sha }), signal: controller.signal,
      });
      if (controller.signal.aborted || project.status !== 'reviewing') return;
      const current = await this.verifyArtifact(project);
      if (!current || project.artifact?.sha256 !== sha || artifactDigest(current.html, current.css) !== sha) throw new Error('Artifact changed during review');
      if (!validReview(result.result)) throw new Error('Quinn returned an invalid review');
      const verdict = guardReview(project, current, result.result);
      project.status = verdict.approved ? 'reviewed' : 'changes_requested';
      this.event(project, 'Quinn', verdict.approved ? 'review' : 'blocked', verdict.summary,
        { findings: verdict.findings, axiom: verdict.axiom, reviewedSha256: sha, usage: result.usage });
    } catch (error) {
      if (!controller.signal.aborted && project.status === 'reviewing') {
        project.status = 'awaiting_review';
        this.event(project, 'Quinn', 'error', error.message);
      }
    } finally { await this.save(project); }
  }
  async runBuild(project, controller) {
    try {
      const { result, usage } = await this.runProvider(project, 'Sam', `build:${project.buildRequestId}`, { system: SAM, input: JSON.stringify({ goal: project.goal, answer: project.answer, plan: project.plan, domainProfile: project.domainProfile }), signal: controller.signal });
      if (controller.signal.aborted) return;
      const artifact = renderArtifact(buildSite(result));
      const dir = join(this.root, project.id);
      await writeFile(join(dir, 'index.html'), artifact.html, { flag: 'wx', mode: 0o600 });
      if (controller.signal.aborted) return;
      await writeFile(join(dir, 'styles.css'), artifact.css, { flag: 'wx', mode: 0o600 });
      if (controller.signal.aborted) return;
      const html = await readFile(join(dir, 'index.html'), 'utf8');
      const css = await readFile(join(dir, 'styles.css'), 'utf8');
      if (controller.signal.aborted) return;
      const actualSha = artifactDigest(html, css);
      if (actualSha !== artifact.sha256) throw new Error('Artifact changed before review');
      const checks = verifyStaticSite(html, css);
      project.artifact = { axiomPolicy: 'v4-adaptive', sha256: artifact.sha256, url: `/artifact/${project.id}/index.html`, checks };
      this.event(project, 'Sam', 'result', `Created index.html and styles.css; SHA-256 ${artifact.sha256}`, { usage, checks });
      project.status = 'reviewing';
      this.event(project, 'Quinn', 'start', `Reviewing the generated files at SHA-256 ${artifact.sha256}`);
      await this.save(project);
      if (controller.signal.aborted) return;
      const review = await this.runProvider(project, 'Quinn', `review:${project.buildRequestId}`, { system: QUINN, input: JSON.stringify({ goal: project.goal, answer: project.answer, plan: project.plan, domainProfile: project.domainProfile, html, css, sha256: actualSha }), signal: controller.signal });
      if (controller.signal.aborted) return;
      const currentHtml = await readFile(join(dir, 'index.html'), 'utf8');
      const currentCss = await readFile(join(dir, 'styles.css'), 'utf8');
      if (controller.signal.aborted) return;
      if (artifactDigest(currentHtml, currentCss) !== actualSha) throw new Error('Artifact changed during review');
      if (!validReview(review.result)) throw new Error('Quinn returned an invalid review');
      const verdict = guardReview(project, { html: currentHtml, css: currentCss }, review.result);
      project.status = verdict.approved ? 'reviewed' : 'changes_requested';
      this.event(project, 'Quinn', verdict.approved ? 'review' : 'blocked', verdict.summary, { findings: verdict.findings, axiom: verdict.axiom, reviewedSha256: artifact.sha256, usage: review.usage });
    } catch (error) {
      if (!controller.signal.aborted) { project.status = 'blocked'; this.event(project, project.artifact ? 'Quinn' : 'Sam', 'error', error.message); }
    } finally {
      if (controller.signal.aborted && !project.artifact) {
        await Promise.all(['index.html', 'styles.css'].map(name => rm(join(this.root, project.id, name), { force: true })));
      }
      await this.save(project);
    }
  }
  async cancel(id) {
    const project = await this.getInternal(id);
    this.requireWorkAllowed(project);
    if (!['building', 'reviewing', 'revising'].includes(project.status)) return publicProject(project);
    this.running.get(id)?.controller.abort();
    project.status = 'cancelled';
    this.event(project, 'Maya', 'cancelled', 'Build cancelled by user');
    await this.save(project);
    return publicProject(project);
  }
  requireWorkAllowed(project) {
    requireActiveProject(project);
    if (this.lifecycle.has(project.id)) throw new Error('Project is busy; wait for work or inspect publishing first');
  }
  async withPublishing(id, action) {
    if (this.lifecycle.has(id) || this.publishing.has(id)) throw new Error('Project is busy; wait for work or inspect publishing first');
    this.publishing.add(id);
    try { requireActiveProject(await this.getInternal(id)); return await action(); }
    finally { this.publishing.delete(id); }
  }
  async list({ archived = false, offset = 0 } = {}) {
    if (typeof archived !== 'boolean') throw new Error('Invalid project view');
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) throw new Error('Invalid project offset');
    let entries = [];
    try { entries = await readdir(this.root, { withFileTypes: true }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const projects = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/.test(entry.name)) continue;
      try {
        const project = await this.getInternal(entry.name);
        if (isArchived(project) === archived) projects.push(publicProject(project));
      } catch { /* skip unreadable project directories */ }
    }
    projects.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || b.id.localeCompare(a.id));
    const page = projects.slice(offset, offset + 25);
    return { projects: page, hasMore: offset + page.length < projects.length, nextOffset: offset + page.length < projects.length ? offset + page.length : null };
  }
  async setArchived(id, expectedVersion, archived) {
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw new Error('Invalid project version');
    if (this.lifecycle.has(id) || this.publishing.has(id)) throw new Error('Project is busy; wait for work or inspect publishing first');
    this.lifecycle.add(id);
    try {
      const project = await this.getInternal(id);
      if ((project.version ?? 0) !== expectedVersion) throw new Error('Project changed; refresh and try again');
      if (isArchived(project) === archived) return publicProject(project);
      const receipt = await readPreviewPublish(this, id);
      if ((project.version ?? 0) !== expectedVersion) throw new Error('Project changed; refresh and try again');
      if (archiveBlocked(project) || this.running.has(id) || ['submitting', 'needs_inspection'].includes(receipt?.status)) throw new Error('Project is busy; wait for work or inspect publishing first');
      const next = structuredClone(project);
      if (archived) next.archivedAt = this.now();
      else delete next.archivedAt;
      await this.save(next);
      this.projects.set(id, next);
      return publicProject(next);
    } finally { this.lifecycle.delete(id); }
  }
  async archive(id, expectedVersion) { return this.setArchived(id, expectedVersion, true); }
  async restore(id, expectedVersion) { return this.setArchived(id, expectedVersion, false); }
  async getInternal(id) {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('Project not found');
    if (this.projects.has(id)) return this.projects.get(id);
    let project;
    try { project = JSON.parse(await readFile(join(await this.checkedWorkspace(id), 'state.json'), 'utf8')); } catch { throw new Error('Project not found'); }
    if (project.id !== id) throw new Error('Project state mismatch');
    // Concurrent readers must share the cached snapshot, never replace a newer one
    // after an asynchronous disk read.
    if (this.projects.has(id)) return this.projects.get(id);
    this.projects.set(id, project);
    if (['building', 'reviewing', 'revising', 'planning', 'clarifying'].includes(project.status)) {
      project.status = 'interrupted';
      this.event(project, 'Maya', 'error', 'The server restarted during work. Inspect the project before starting a new run.');
      await this.save(project);
    }
    this.projects.set(id, project);
    return project;
  }
  async verifyArtifact(project) {
    if (!project.artifact) return null;
    let html, css;
    try {
      const dir = await this.checkedWorkspace(project.id);
      const artifactDir = project.artifact.revisionId && /^[0-9a-f-]{36}$/.test(project.artifact.revisionId)
        ? join(dir, 'revisions', project.artifact.revisionId) : dir;
      [html, css] = await Promise.all(['index.html', 'styles.css'].map(async name => {
        const path = join(artifactDir, name);
        const details = await lstat(path);
        if (!details.isFile() || details.isSymbolicLink()) throw new Error('Artifact path invalid');
        return readFile(path);
      }));
    }
    catch { /* missing files invalidate the receipt */ }
    // The file reads above may have overlapped Archive/Restore. Do not enqueue a
    // stale integrity snapshot behind the lifecycle write or replace its state.
    if (this.lifecycle.has(project.id)) throw new Error('Project is busy; wait for work or inspect publishing first');
    if (this.projects.get(project.id) !== project) throw new Error('Project changed; refresh and try again');
    const digest = html && css ? artifactDigest(html, css) : null;
    if (digest !== project.artifact.sha256) {
      project.status = 'blocked';
      project.artifact = null;
      this.event(project, 'System', 'error', 'Generated files changed after review; the artifact receipt is invalid.');
      await this.save(project);
      return null;
    }
    return { html, css };
  }
  async get(id) { const project = await this.getInternal(id); await this.verifyArtifact(project); return publicProject(project); }
  async artifact(id, name, revisionId) {
    if (!['index.html', 'styles.css'].includes(name)) throw new Error('Artifact not found');
    const project = await this.getInternal(id);
    if (!project.artifact) throw new Error('Artifact not found');
    if (revisionId && revisionId !== project.artifact.revisionId) throw new Error('Artifact not found');
    const verified = await this.verifyArtifact(project);
    if (!verified) throw new Error('Artifact not found');
    return verified[name === 'index.html' ? 'html' : 'css'];
  }
}
