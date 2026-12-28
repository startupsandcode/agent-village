import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHostedProjectAccess } from '../lib/hosted-project-access.mjs';
import { createHostedBudget } from '../lib/hosted-budget.mjs';
import { createHostedCoordinator } from '../lib/hosted-coordinator.mjs';
import { createHostedMayaHandler } from '../api/maya-projects.mjs';
import { createNeonHostedRuntime } from '../lib/neon-runtime.mjs';
import { artifactDigest } from '../lib/static-site.mjs';
import { usageReceipt } from '../lib/usage.mjs';
import { MAYA } from '../lib/project-roles.mjs';

test('Maya clarification instructions name the required question field', () => {
  assert.match(MAYA, /exactly one key: question/);
  assert.match(MAYA, /at most 300 characters/);
});

const env = { OFFICE_ALLOWED_ORIGINS: 'https://office.example', OFFICE_RUN_ALLOWED_EMAILS: 'owner@example.com' };
const auth = { authorize: cookie => cookie === 'owner' ? { status: 200, sub: 'owner-sub', email: 'owner@example.com' }
  : cookie === 'other' ? { status: 200, sub: 'other-sub', email: 'owner@example.com' }
    : cookie === 'viewer' ? { status: 200, sub: 'viewer-sub', email: 'viewer@example.com' } : { status: 401 } };

function memory() {
  const rows = new Map(); const requests = new Map(); const claims = new Set();
  const store = {
    async create({ ownerSub, id, requestId, snapshot }) {
      const existing = requests.get(`${ownerSub}:${requestId}`);
      if (existing) return rows.get(`${ownerSub}:${existing}`);
      const row = { id, version: 0, snapshot: structuredClone(snapshot) };
      rows.set(`${ownerSub}:${id}`, row); requests.set(`${ownerSub}:${requestId}`, id);
      return structuredClone(row);
    },
    async read({ ownerSub, id }) { return structuredClone(rows.get(`${ownerSub}:${id}`) ?? null); },
    async update({ ownerSub, id, expectedVersion, snapshot }) {
      const row = rows.get(`${ownerSub}:${id}`);
      if (!row || row.version !== expectedVersion) return null;
      const changed = { id, version: row.version + 1, snapshot: structuredClone(snapshot) };
      rows.set(`${ownerSub}:${id}`, changed); return structuredClone(changed);
    },
  };
  const budget = { calls: 0, async reserve(cookie, claim) {
    const ownerSub = auth.authorize(cookie).sub;
    const key = `${ownerSub}:${claim.month}:${claim.kind}:${claim.id}`;
    if (claims.has(key)) return true;
    const mine = [...claims].filter(value => value.startsWith(`${ownerSub}:${claim.month}:`));
    if (claim.kind === 'project' && mine.filter(value => value.includes(':project:')).length >= claim.maxProjects) return false;
    if (claim.kind !== 'project' && mine.filter(value => !value.includes(':project:')).length >= claim.maxCalls) return false;
    claims.add(key); this.calls++; return true;
  } };
  return { store, budget, rows };
}
function response() { return { statusCode: 0, headers: {}, body: '', setHeader(name, value) { this.headers[name] = value; }, end(value) { this.body = value; } }; }
async function call(handler, cookie, body, { method = 'POST', origin = 'https://office.example', url = '/api/maya-projects', fetchSite = 'same-origin' } = {}) {
  const result = response();
  await handler({ method, url, body, headers: { host: 'office.example', cookie, origin, 'sec-fetch-site': fetchSite, 'content-type': 'application/json' } }, result);
  return { status: result.statusCode, value: result.headers['Content-Type']?.startsWith('application/json') ? JSON.parse(result.body) : result.body, headers: result.headers };
}
const site = { title: 'Garden Club', theme: 'forest', sections: [
  { type: 'hero', heading: 'Grow together', body: 'A garden club for neighbors.', actionText: 'Explore' },
  { type: 'text', heading: 'Join us', body: 'Meet your neighbors and learn to grow vegetables.' },
] };

test('dashboard route lists only the signed-in operator’s projects without starting a run', async () => {
  const reads = [];
  const coordinator = { async list(cookie, offset) { reads.push([cookie, offset]); return {
    projects: [{ id: 'project-1', goal: 'Garden site', status: 'building', latestAgent: 'Sam' }],
    hasMore: false, nextOffset: null,
  }; } };
  const handler = createHostedMayaHandler({ env, auth, coordinator, enabled: true });
  assert.equal((await call(handler, 'viewer', null, { method: 'GET', url: '/api/maya-projects' })).status, 403);
  assert.equal((await call(handler, 'other', null, { method: 'GET', url: '/api/maya-projects', fetchSite: 'cross-site' })).status, 403);
  assert.equal((await call(handler, 'owner', null, { method: 'GET', url: '/api/maya-projects?offset=-1' })).status, 400);
  const page = await call(handler, 'owner', null, { method: 'GET', url: '/api/maya-projects?offset=25' });
  assert.equal(page.status, 200);
  assert.equal(page.value.projects[0].goal, 'Garden site');
  assert.deepEqual(reads, [['owner', 25]]);
});

test('hosted usage records one call per stage even when cancellation wins after provider response', async () => {
  const { store, budget } = memory();
  const calls = new Map();
  const usage = {
    async begin(_cookie, claim) { if (!calls.has(claim.callId)) calls.set(claim.callId, { ...claim, state: 'pending' }); },
    async complete(_cookie, callId, provider, model, tokens) { const row = calls.get(callId); if (row?.state === 'pending') Object.assign(row, usageReceipt(provider, model, tokens)); },
  };
  let releaseBuild; let buildStarted;
  const gate = new Promise(resolve => { releaseBuild = resolve; });
  const started = new Promise(resolve => { buildStarted = resolve; });
  let count = 0;
  const provider = { name: 'openai', model: 'gpt-4.1-mini', async generate() {
    count++;
    if (count === 1) return { result: { question: 'Who?' }, usage: { input: 10, output: 20 } };
    if (count === 2) return { result: { summary: 'Site', audience: 'Neighbors', acceptance: ['Inform', 'Invite'], decision: 'Build site' }, usage: null };
    buildStarted(); await gate;
    return { result: site, usage: { input: 40, output: 50 } };
  } };
  const coordinator = createHostedCoordinator({ access: createHostedProjectAccess({ auth, store }), budget, provider, usage });
  const created = await coordinator.create('owner', 'Garden website', 'create-usage-1');
  const planned = await coordinator.answer('owner', created.id, 'Neighbors', 'answer-usage-1');
  assert.equal(planned.status, 'ready');
  const building = coordinator.build('owner', created.id, 'build-usage-1');
  await started;
  assert.equal((await coordinator.cancel('owner', created.id)).status, 'cancelled');
  releaseBuild();
  assert.equal((await building).status, 'cancelled');
  assert.equal((await coordinator.build('owner', created.id, 'build-usage-1')).status, 'cancelled');
  assert.equal(count, 3);
  assert.equal(calls.size, 3);
  assert.equal(calls.get(`${created.id}:build:build-usage-1`).state, 'measured');
  assert.equal(calls.get(`${created.id}:build:build-usage-1`).inputTokens, 40);
  assert.equal(calls.get(`${created.id}:answer:answer-usage-1`).state, 'unreported');
});

test('hosted provider error preserves reported tokens without claiming a successful stage', async () => {
  const { store, budget } = memory();
  const receipts = [];
  const usage = { async begin() {}, async complete(_cookie, _id, provider, model, tokens) { receipts.push(usageReceipt(provider, model, tokens)); } };
  const provider = { name: 'openai', model: 'gpt-4.1-mini', async generate() {
    const error = new Error('Provider output truncated at token limit'); error.usage = { input: 12, output: 1800 }; throw error;
  } };
  const coordinator = createHostedCoordinator({ access: createHostedProjectAccess({ auth, store }), budget, provider, usage });
  const result = await coordinator.create('owner', 'Garden website', 'create-error-1');
  assert.equal(result.status, 'question_error');
  assert.equal(result.retryQuestionAvailable, true);
  assert.equal(result.events.at(-1).type, 'error');
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].state, 'measured');
  assert.equal(receipts[0].outputTokens, 1800);
});

test('one failed Quinn response keeps the artifact inspectable and permits one budgeted review retry', async () => {
  const { store, budget } = memory();
  const replies = [{ question: 'Which colors?' },
    { summary: 'Garden site', audience: 'Neighbors', acceptance: ['Explain club', 'Invite neighbors'], decision: 'Build static site' },
    site, { approved: true, summary: 'Matches the plan' },
    { approved: true, summary: 'Matches the plan', findings: [] }];
  const formats = [];
  const provider = { async generate({ format }) { formats.push(format); return { result: replies.shift(), usage: { input: 10, output: 20 } }; } };
  const coordinator = createHostedCoordinator({ access: createHostedProjectAccess({ auth, store }), budget, provider });
  const handler = createHostedMayaHandler({ env, auth, coordinator, enabled: true });
  const started = await call(handler, 'owner', { action: 'create', goal: 'Garden website', requestId: 'create-review-retry-1' });
  const id = started.value.id;
  await call(handler, 'owner', { action: 'answer', id, answer: 'Forest green', requestId: 'answer-review-retry-1' });
  const built = await call(handler, 'owner', { action: 'build', id, requestId: 'build-review-retry-1' });
  const failed = await call(handler, 'owner', { action: 'review', id, requestId: 'review-retry-first' });
  assert.equal(failed.value.status, 'blocked');
  assert.equal(failed.value.retryReviewAvailable, true);
  assert.equal(failed.value.artifact.sha256, built.value.artifact.sha256);
  assert.doesNotMatch(JSON.stringify(failed.value), /"files"/);
  const artifact = await call(handler, 'owner', null, { method: 'GET', url: `/api/maya-projects?id=${id}&file=index.html` });
  assert.equal(artifact.status, 200);
  assert.match(artifact.value, /Garden Club/);
  const reviewed = await call(handler, 'owner', { action: 'review', id, requestId: 'review-retry-second' });
  assert.equal(reviewed.value.status, 'reviewed');
  assert.equal(reviewed.value.retryReviewAvailable, false);
  assert.equal(reviewed.value.events.at(-1).reviewedSha256, built.value.artifact.sha256);
  assert.deepEqual(formats, [undefined, undefined, undefined, 'review', 'review']);
  assert.equal(budget.calls, 6); // project and five separately reserved provider calls
  const duplicate = await call(handler, 'owner', { action: 'review', id, requestId: 'review-retry-second' });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.value.status, 'reviewed');
  assert.equal(formats.length, 5);
});

test('hosted budget counts a revision once, enforces the call cap and rejects unknown kinds', async () => {
  const claims = new Set();
  let calls = 0;
  const transaction = work => work(async (sql, params) => {
    if (sql.startsWith('SELECT 1 FROM village_budget_claims')) return { rows: claims.has(params[2]) ? [{}] : [] };
    if (sql.startsWith('UPDATE village_monthly_budget')) {
      const [, , projects, increment, micros, , maxCalls] = params;
      assert.deepEqual([projects, increment, micros, maxCalls], [0, 1, 1000, 1]);
      if (calls + increment > maxCalls) return { rows: [] };
      calls += increment;
      return { rows: [{}] };
    }
    if (sql.startsWith('INSERT INTO village_budget_claims')) claims.add(params[2]);
    return { rows: [] };
  });
  const budget = createHostedBudget({ transaction, auth });
  const claim = { id: 'project-revision-attempt-1', kind: 'revise', month: '2026-12',
    maxProjects: 1, maxCalls: 1, maxReservedMicros: 5000, reservedMicros: 1000 };
  assert.equal(await budget.reserve('owner', claim), true);
  assert.equal(await budget.reserve('owner', claim), true);
  assert.equal(await budget.reserve('owner', { ...claim, id: 'project-revision-attempt-2' }), false);
  await assert.rejects(budget.reserve('owner', { ...claim, kind: 'unknown' }), /Invalid budget claim/);
  assert.equal(calls, 1);
  assert.deepEqual([...claims], ['revise:project-revision-attempt-1']);
});

test('a rejected Quinn review permits one budgeted Sam revision and re-review of its new receipt', async () => {
  const { store, budget } = memory();
  const revisedSite = { ...site, sections: [...site.sections, { type: 'text', heading: 'Join the club', body: 'Sign up for a garden visit.' }] };
  const replies = [{ question: 'Which colors?' },
    { summary: 'Garden site', audience: 'Neighbors', acceptance: ['Explain club', 'Invite neighbors'], decision: 'Build static site' },
    site, { approved: false, summary: 'Add a signup step.', findings: ['No signup instructions'] },
    revisedSite, { approved: true, summary: 'Signup instructions resolve the finding.', findings: [] }];
  const inputs = [];
  const provider = { async generate(args) { inputs.push(args); return { result: replies.shift(), usage: { input: 10, output: 20 } }; } };
  const handler = createHostedMayaHandler({ env, auth, coordinator: createHostedCoordinator({ access: createHostedProjectAccess({ auth, store }), budget, provider }), enabled: true });
  const created = await call(handler, 'owner', { action: 'create', goal: 'Garden website', requestId: 'create-revision-123' });
  const id = created.value.id;
  await call(handler, 'owner', { action: 'answer', id, answer: 'Forest green', requestId: 'answer-revision-123' });
  const built = await call(handler, 'owner', { action: 'build', id, requestId: 'build-revision-123' });
  const rejected = await call(handler, 'owner', { action: 'review', id, requestId: 'review-reject-123' });
  assert.equal(rejected.value.status, 'changes_requested');
  assert.equal(rejected.value.revisionAvailable, true);
  const oldSha = rejected.value.artifact.sha256;
  const revised = await call(handler, 'owner', { action: 'revise', id, requestId: 'revise-once-123' });
  assert.equal(revised.status, 200);
  assert.equal(revised.value.status, 'awaiting_review');
  assert.notEqual(revised.value.artifact.sha256, oldSha);
  assert.equal(revised.value.revisionAvailable, false);
  assert.equal(JSON.parse(inputs[4].input).reviewSummary, 'Add a signup step.');
  assert.deepEqual(JSON.parse(inputs[4].input).findings, ['No signup instructions']);
  assert.match(JSON.parse(inputs[4].input).currentHtml, /Grow together/);
  assert.equal(built.value.artifact.sha256, oldSha);
  const duplicate = await call(handler, 'owner', { action: 'revise', id, requestId: 'revise-once-123' });
  assert.equal(duplicate.value.version, revised.value.version);
  assert.equal(inputs.length, 5);
  const approved = await call(handler, 'owner', { action: 'review', id, requestId: 'review-revised-123' });
  assert.equal(approved.value.status, 'reviewed');
  assert.equal(JSON.parse(inputs[3].input).priorFindings, undefined);
  assert.deepEqual(JSON.parse(inputs[5].input).priorFindings, ['No signup instructions']);
  assert.match(inputs[5].system, /owner-specified fallback/);
  assert.equal(approved.value.events.at(-1).reviewedSha256, approved.value.artifact.sha256);
  assert.equal(budget.calls, 7); // project, four initial providers, revision, and re-review
  assert.equal(inputs.length, 6);
  assert.equal((await call(handler, 'owner', { action: 'review', id, requestId: 'review-revised-123' })).value.version, approved.value.version);
  assert.equal((await call(handler, 'owner', { action: 'revise', id, requestId: 'revise-again-123' })).status, 400);
  assert.equal(inputs.length, 6);
});

test('failed hosted revision preserves the prior artifact and allows one budgeted recovery attempt', async () => {
  const { store, budget } = memory();
  const revisedSite = { ...site, sections: [...site.sections, { type: 'text', heading: 'Join us', body: 'Sign up today.' }] };
  const replies = [{ question: 'Which colors?' },
    { summary: 'Garden site', audience: 'Neighbors', acceptance: ['Explain club', 'Invite neighbors'], decision: 'Build static site' },
    site, { approved: false, summary: 'Add signup instructions.', findings: ['No signup instructions'] },
    revisedSite, { approved: true, summary: 'Finding resolved.', findings: [] }];
  let calls = 0;
  const provider = { async generate() { calls++; if (calls === 5) throw new Error('Temporary provider failure'); return { result: replies.shift(), usage: { input: 10, output: 20 } }; } };
  const handler = createHostedMayaHandler({ env, auth, coordinator: createHostedCoordinator({ access: createHostedProjectAccess({ auth, store }), budget, provider }), enabled: true });
  const created = await call(handler, 'owner', { action: 'create', goal: 'Garden website', requestId: 'create-recovery-123' });
  const id = created.value.id;
  await call(handler, 'owner', { action: 'answer', id, answer: 'Forest green', requestId: 'answer-recovery-123' });
  await call(handler, 'owner', { action: 'build', id, requestId: 'build-recovery-123' });
  const rejected = await call(handler, 'owner', { action: 'review', id, requestId: 'review-recovery-1' });
  const oldSha = rejected.value.artifact.sha256;
  const failed = await call(handler, 'owner', { action: 'revise', id, requestId: 'revise-failed-123' });
  assert.equal(failed.value.status, 'changes_requested');
  assert.equal(failed.value.artifact.sha256, oldSha);
  assert.equal(failed.value.revisionAvailable, true);
  const duplicate = await call(handler, 'owner', { action: 'revise', id, requestId: 'revise-failed-123' });
  assert.equal(duplicate.value.version, failed.value.version);
  assert.equal(calls, 5);
  const recovered = await call(handler, 'owner', { action: 'revise', id, requestId: 'revise-retry-123' });
  assert.equal(recovered.value.status, 'awaiting_review');
  assert.equal(recovered.value.revisionAvailable, false);
  assert.notEqual(recovered.value.artifact.sha256, oldSha);
  const approved = await call(handler, 'owner', { action: 'review', id, requestId: 'review-recovered-123' });
  assert.equal(approved.value.status, 'reviewed');
  assert.equal(calls, 7);
  assert.equal(budget.calls, 8); // project plus seven budgeted provider attempts
});

test('a delayed second Quinn retry cannot run after the one allowed retry fails', async () => {
  const { store, budget } = memory();
  const baseAccess = createHostedProjectAccess({ auth, store });
  let hold = false; let reads = 0; let releaseRead; let readReached;
  const gate = new Promise(resolve => { releaseRead = resolve; });
  const reached = new Promise(resolve => { readReached = resolve; });
  const access = { ...baseAccess, async read(cookie, id) {
    if (hold && ++reads === 2) { readReached(); await gate; }
    return baseAccess.read(cookie, id);
  } };
  const replies = [{ question: 'Which colors?' },
    { summary: 'Garden site', audience: 'Neighbors', acceptance: ['Explain club', 'Invite neighbors'], decision: 'Build site' },
    site, { approved: true, summary: 'Invalid first review' },
    { approved: true, summary: 'Invalid retry' },
    { approved: true, summary: 'Would wrongly approve', findings: [] }];
  let providerCalls = 0;
  const provider = { async generate() { providerCalls++; return { result: replies.shift(), usage: { input: 10, output: 20 } }; } };
  const coordinator = createHostedCoordinator({ access, budget, provider });
  const created = await coordinator.create('owner', 'Garden website', 'create-review-race');
  await coordinator.answer('owner', created.id, 'Forest green', 'answer-review-race');
  await coordinator.build('owner', created.id, 'build-review-race');
  assert.equal((await coordinator.review('owner', created.id, 'review-race-initial')).status, 'blocked');

  hold = true;
  const delayed = coordinator.review('owner', created.id, 'review-race-delayed');
  await reached; // delayed call passed the eligibility read but has not read the CAS snapshot
  const firstRetry = await coordinator.review('owner', created.id, 'review-race-first');
  assert.equal(firstRetry.status, 'blocked');
  assert.equal(firstRetry.retryReviewAvailable, false);
  releaseRead();
  await assert.rejects(delayed, /Action not expected/);
  assert.equal(providerCalls, 5);
  assert.equal(budget.calls, 6); // project plus five actual provider calls
  assert.equal((await coordinator.read('owner', created.id)).status, 'blocked');
});

test('hosted route completes a scoped mock goal, plan, build, review and artifact flow', async () => {
  const { store, budget } = memory();
  const replies = [{ question: 'Who is it for?' }, { summary: 'Garden site', audience: 'Neighbors', acceptance: ['Explain club', 'Invite neighbors'], decision: 'Build static site' }, site,
    { approved: true, summary: 'Matches the plan', findings: [] }];
  const provider = { calls: 0, async generate() { return { result: replies[this.calls++], usage: { input: 10, output: 20 } }; } };
  const coordinator = createHostedCoordinator({ access: createHostedProjectAccess({ auth, store }), budget, provider });
  const handler = createHostedMayaHandler({ env, auth, coordinator, enabled: true });
  const created = await call(handler, 'owner', { action: 'create', goal: 'Neighborhood garden website', requestId: 'create-12345' });
  assert.equal(created.status, 200); assert.equal(created.value.status, 'needs_answer');
  assert.equal((await call(handler, 'owner', { action: 'create', goal: 'Neighborhood garden website', requestId: 'create-12345' })).value.id, created.value.id);
  assert.equal(provider.calls, 1);
  const id = created.value.id;
  assert.equal((await call(handler, 'other', null, { method: 'GET', url: `/api/maya-projects?id=${id}` })).status, 404);
  assert.equal((await call(handler, 'other', { action: 'cancel', id })).status, 404);
  assert.equal((await call(handler, 'owner', { action: 'answer', id, answer: 'Local neighbors', requestId: ['answer-12345'] })).status, 400);
  assert.equal(provider.calls, 1);
  const planned = await call(handler, 'owner', { action: 'answer', id, answer: 'Local neighbors', requestId: 'answer-12345' });
  assert.equal(planned.value.status, 'ready');
  const built = await call(handler, 'owner', { action: 'build', id, requestId: 'build-12345' });
  assert.equal(built.value.status, 'awaiting_review');
  const reviewed = await call(handler, 'owner', { action: 'review', id, requestId: 'review-12345' });
  assert.equal(reviewed.value.status, 'reviewed'); assert.equal(provider.calls, 4);
  assert.equal(reviewed.value.events.at(-1).reviewedSha256, reviewed.value.artifact.sha256);
  assert.ok(!JSON.stringify(reviewed.value).includes('"files"'));
  const artifact = await call(handler, 'owner', null, { method: 'GET', url: `/api/maya-projects?id=${id}&file=index.html` });
  assert.equal(artifact.status, 200); assert.match(artifact.value, /Grow together/);
  assert.equal((await call(handler, 'other', null, { method: 'GET', url: `/api/maya-projects?id=${id}&file=index.html` })).status, 404);

  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  const artifactRewrite = config.rewrites.find(rule => rule.source === '/api/maya-artifacts/:id/:file');
  assert.equal(artifactRewrite?.destination, '/api/maya-projects?id=:id&file=:file');
  const server = createServer((request, response) => {
    const match = /^\/api\/maya-artifacts\/([0-9a-f-]+)\/(index\.html|styles\.css)$/.exec(request.url);
    if (!match) { response.writeHead(404); response.end(); return; }
    request.url = artifactRewrite.destination.replace(':id', match[1]).replace(':file', match[2]);
    handler(request, response);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const networkGet = (path, cookie) => new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: '127.0.0.1', port, path, headers: { host: 'office.example', ...(cookie ? { cookie } : {}) } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8'), headers: response.headers }));
    });
    request.on('error', reject); request.end();
  });
  try {
    const htmlUrl = `https://office.example/api/maya-artifacts/${id}/index.html`;
    const htmlResponse = await networkGet(new URL(htmlUrl).pathname, 'owner');
    assert.equal(htmlResponse.status, 200);
    assert.equal(htmlResponse.body, artifact.value); // the exact reviewed bytes, without rewriting
    assert.match(htmlResponse.headers['content-type'], /^text\/html/);
    assert.equal(htmlResponse.headers['cache-control'], 'no-store');
    const stylesheet = /<link rel="stylesheet" href="([^"]+)">/.exec(htmlResponse.body)?.[1];
    assert.equal(stylesheet, 'styles.css');
    const cssPath = new URL(stylesheet, htmlUrl).pathname;
    assert.equal(cssPath, `/api/maya-artifacts/${id}/styles.css`);
    const cssResponse = await networkGet(cssPath, 'owner');
    assert.equal(cssResponse.status, 200);
    assert.match(cssResponse.headers['content-type'], /^text\/css/);
    assert.equal(artifactDigest(htmlResponse.body, cssResponse.body), reviewed.value.artifact.sha256);
    for (const path of [new URL(htmlUrl).pathname, cssPath]) {
      assert.equal((await networkGet(path, 'other')).status, 404);
      assert.equal((await networkGet(path, 'viewer')).status, 403);
      assert.equal((await networkGet(path)).status, 401);
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('hosted route rejects viewer spend, cross-site requests and forged project state', async () => {
  const { store, budget } = memory(); let calls = 0;
  const provider = { async generate() { calls++; throw new Error('Should not run'); } };
  const handler = createHostedMayaHandler({ env, auth, coordinator: createHostedCoordinator({ access: createHostedProjectAccess({ auth, store }), budget, provider }), enabled: true });
  const body = { action: 'create', goal: 'A website', requestId: 'create-12345' };
  assert.equal((await call(handler, 'viewer', body)).status, 403);
  assert.equal((await call(handler, 'owner', body, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await call(handler, 'owner', body, { fetchSite: 'cross-site' })).status, 403);
  assert.equal((await call(handler, 'owner', { ...body, status: 'reviewed', snapshot: { files: 'forged' } })).status, 400);
  for (const requestId of [['create-12345'], [['create-12345']], 12345678, { value: 'create-12345' }]) {
    assert.equal((await call(handler, 'owner', { ...body, requestId })).status, 400);
  }
  assert.equal((await call(handler, 'owner', { action: '__proto__' })).status, 400);
  assert.equal(calls, 0);
  assert.equal(budget.calls, 0);
  assert.equal((await call(createHostedMayaHandler({ env, auth }), 'owner', body)).status, 503);
});

test('hosted runtime opens only after operator and origin checks, then closes its pool', async () => {
  let opened = 0; let closed = 0;
  class Pool {
    constructor() { opened++; }
    query() { return { rows: [] }; }
    async connect() { return { query: async () => ({ rows: [] }), release() {} }; }
    async end() { closed++; }
  }
  const settings = { ...env, VILLAGE_DATABASE_URL: 'postgres://placeholder', OPENAI_API_KEY: 'fake' };
  const runtimeFactory = options => createNeonHostedRuntime({ ...options, PoolClass: Pool });
  const handler = createHostedMayaHandler({ env: settings, auth, runtimeFactory, enabled: true });
  assert.equal((await call(handler, 'viewer', null, { method: 'GET', url: '/api/maya-projects?id=bad' })).status, 403);
  assert.equal((await call(handler, 'owner', null, { method: 'GET', url: '/api/maya-projects?id=bad', fetchSite: 'cross-site' })).status, 403);
  assert.equal((await call(handler, 'owner', { action: 'create', goal: 'Site', requestId: 'request-123', snapshot: { status: 'reviewed' } })).status, 400);
  assert.equal(opened, 0);
  assert.equal((await call(handler, 'owner', null, { method: 'GET', url: '/api/maya-projects?id=6ba7b810-9dad-41d1-80b4-00c04fd430c8' })).status, 404);
  assert.equal(opened, 1); assert.equal(closed, 1);
  await assert.rejects(createNeonHostedRuntime({ env: { ...settings, VILLAGE_OPENAI_MODEL: 'expensive-custom-model' }, auth, PoolClass: Pool }), /outside the pilot budget/);
  await assert.rejects(createNeonHostedRuntime({ env: { ...settings, VILLAGE_OPENAI_MODEL: 'gpt-4.1-mini' }, auth, PoolClass: Pool }), /outside the pilot budget/);
  assert.equal(opened, 1);
  const luna = await createNeonHostedRuntime({ env: { ...settings, VILLAGE_OPENAI_MODEL: 'gpt-6-luna' }, auth, PoolClass: Pool });
  await luna.close();
  assert.equal(opened, 2); assert.equal(closed, 2);
});

test('hosted runtime stops before any provider call when additive usage migration is missing', async () => {
  let closed = 0;
  class Pool {
    async query() { throw new Error('missing relation'); }
    async end() { closed++; }
  }
  await assert.rejects(createNeonHostedRuntime({ env: { ...env, VILLAGE_DATABASE_URL: 'postgres://placeholder', OPENAI_API_KEY: 'fake' }, auth, PoolClass: Pool }), /usage migration/);
  assert.equal(closed, 1);
});

test('hosted runtime closes its pool before any provider call when 003 domain migration is missing', async () => {
  let closed = 0; const queries = [];
  class Pool {
    async query(sql) { queries.push(sql); if (sql.includes('village_domain_profiles')) throw new Error('missing relation'); return { rows: [] }; }
    async end() { closed++; }
  }
  await assert.rejects(createNeonHostedRuntime({ env: { ...env, VILLAGE_DATABASE_URL: 'postgres://placeholder', OPENAI_API_KEY: 'fake' }, auth, PoolClass: Pool }), /domain migration/);
  assert.equal(closed, 1);
  assert.deepEqual(queries, ['SELECT 1 FROM village_provider_usage LIMIT 0', 'SELECT 1 FROM village_domain_profiles LIMIT 0']);
});

test('hosted cancellation wins over an in-flight mock build', async () => {
  const { store, budget } = memory();
  let release; const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const provider = { async generate() { calls++; if (calls === 1) return { result: { question: 'For whom?' }, usage: {} };
    if (calls === 2) return { result: { summary: 'Site', audience: 'Neighbors', acceptance: ['Inform', 'Invite'], decision: 'Build site' }, usage: {} };
    await gate; return { result: site, usage: {} }; } };
  const coordinator = createHostedCoordinator({ access: createHostedProjectAccess({ auth, store }), budget, provider });
  const created = await coordinator.create('owner', 'Garden website', 'create-12345');
  await coordinator.answer('owner', created.id, 'Neighbors', 'answer-12345');
  const building = coordinator.build('owner', created.id, 'build-12345');
  for (let i = 0; i < 50 && calls < 3; i++) await new Promise(resolve => setTimeout(resolve, 1));
  const cancelled = await coordinator.cancel('owner', created.id);
  assert.equal(cancelled.status, 'cancelled');
  release();
  assert.equal((await building).status, 'cancelled');
  assert.equal((await coordinator.read('owner', created.id)).artifact, null);
});

test('hosted start exposes a cancellable clarification before the provider returns', async () => {
  const { store, budget } = memory();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const provider = { async generate() { calls++; await gate; return { result: { question: 'Who is it for?' }, usage: {} }; } };
  const coordinator = createHostedCoordinator({ access: createHostedProjectAccess({ auth, store }), budget, provider });
  const handler = createHostedMayaHandler({ env, auth, coordinator, enabled: true });
  const started = await call(handler, 'owner', { action: 'start', goal: 'Garden website', requestId: 'start-12345' });
  assert.equal(started.status, 200);
  assert.equal(started.value.status, 'clarifying');
  assert.equal(calls, 0);
  assert.equal((await call(handler, 'owner', { action: 'start', goal: 'Garden website', requestId: 'start-12345' })).value.id, started.value.id);
  const clarifying = call(handler, 'owner', { action: 'clarify', id: started.value.id });
  for (let i = 0; i < 50 && calls < 1; i++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(calls, 1);
  assert.equal((await call(handler, 'owner', null, { method: 'GET', url: `/api/maya-projects?id=${started.value.id}` })).value.status, 'clarifying');
  assert.equal((await call(handler, 'owner', { action: 'clarify', id: started.value.id })).value.status, 'clarifying');
  assert.equal(calls, 1);
  assert.equal((await call(handler, 'owner', { action: 'cancel', id: started.value.id })).value.status, 'cancelled');
  release();
  assert.equal((await clarifying).value.status, 'cancelled');
  assert.equal((await call(handler, 'owner', null, { method: 'GET', url: `/api/maya-projects?id=${started.value.id}` })).value.status, 'cancelled');
});

test('clarification claims the execution month and rejects an expired start', async () => {
  const { store } = memory();
  let clock = Date.parse('2026-01-31T23:59:55Z');
  const claims = []; let providerCalls = 0;
  let denyClarification = false;
  const budget = { async reserve(_cookie, claim) { claims.push(claim); return !(denyClarification && claim.kind === 'clarify'); } };
  const provider = { async generate() { providerCalls++; return { result: { question: 'Who is it for?' }, usage: {} }; } };
  const coordinator = createHostedCoordinator({ access: createHostedProjectAccess({ auth, store }), budget, provider, now: () => clock });
  const first = await coordinator.start('owner', 'Garden website', 'jan-project-123');
  assert.deepEqual(claims.map(claim => [claim.kind, claim.month]), [['project', '2026-01']]);
  clock = Date.parse('2026-02-01T00:00:05Z');
  assert.equal((await coordinator.clarify('owner', first.id)).status, 'needs_answer');
  assert.deepEqual(claims.map(claim => [claim.kind, claim.month]), [['project', '2026-01'], ['clarify', '2026-02']]);
  assert.equal(providerCalls, 1);

  const stale = await coordinator.start('owner', 'Old garden website', 'stale-project-123');
  clock += 91_000;
  assert.equal((await coordinator.clarify('owner', stale.id)).status, 'interrupted');
  assert.equal(providerCalls, 1);
  assert.deepEqual(claims.map(claim => claim.kind), ['project', 'clarify', 'project']);

  const capped = await coordinator.start('owner', 'Capped website', 'capped-project-123');
  denyClarification = true;
  await assert.rejects(coordinator.clarify('owner', capped.id), /Monthly project or provider budget reached/);
  assert.equal(providerCalls, 1);
});

test('hosted retryQuestion action keeps a failed project and deduplicates the provider call', async () => {
  const { store, budget } = memory();
  let calls = 0;
  const provider = { redact: value => value, async generate() {
    calls++;
    return { result: calls === 1 ? {} : { question: 'Who should visit this site?' }, usage: {} };
  } };
  const coordinator = createHostedCoordinator({ access: createHostedProjectAccess({ auth, store }), budget, provider });
  const handler = createHostedMayaHandler({ env, auth, coordinator, enabled: true });
  const failed = await call(handler, 'owner', { action: 'create', goal: 'Neighborhood garden website', requestId: 'create-retry-123' });
  assert.equal(failed.status, 200);
  assert.equal(failed.value.status, 'question_error');
  assert.equal(failed.value.retryQuestionAvailable, true);
  assert.equal((await call(handler, 'other', { action: 'retryQuestion', id: failed.value.id, requestId: 'retry-other-123' })).status, 404);
  assert.equal((await call(handler, 'owner', { action: 'retryQuestion', id: failed.value.id })).status, 400);
  assert.equal(calls, 1);
  const retried = await call(handler, 'owner', { action: 'retryQuestion', id: failed.value.id, requestId: 'retry-question-123' });
  assert.equal(retried.status, 200);
  assert.equal(retried.value.status, 'needs_answer');
  assert.equal(retried.value.events.at(-1).message, 'Who should visit this site?');
  assert.equal((await call(handler, 'owner', { action: 'retryQuestion', id: failed.value.id, requestId: 'retry-question-123' })).value.version, retried.value.version);
  assert.equal(calls, 2);
});

test('hosted Adaptive holds a price despite a clean Quinn approval and keeps operator evidence server-side', async () => {
  const { store, budget } = memory();
  const priced = structuredClone(site);
  priced.sections[0].body = 'Annual fee $55';
  const replies = [{ question: 'Which fee?' },
    { summary: 'Club site', audience: 'Neighbors', acceptance: ['Explain club', 'Explain fee'], decision: 'Build static site' },
    priced, { approved: true, summary: 'Matches the plan', findings: [] }];
  const inputs = [];
  const provider = { async generate({ input }) { inputs.push(JSON.parse(input)); return { result: replies.shift() }; } };
  const coordinator = createHostedCoordinator({ access: createHostedProjectAccess({ auth, store }), budget, provider });
  const { id } = await coordinator.create('owner', 'Garden website', 'create-guard');
  await coordinator.answer('owner', id, 'Annual fee $55', 'answer-guard');
  await coordinator.build('owner', id, 'build-guard');
  const reviewed = await coordinator.review('owner', id, 'review-guard');
  assert.equal(reviewed.status, 'changes_requested');
  assert.equal(inputs.length, 4);
  assert.equal(inputs.at(-1).site[0], site.theme);
  assert.equal(inputs.at(-1).css, undefined);
  assert.equal(reviewed.events.at(-1).axiom.quinn, true);
  assert.equal(reviewed.events.at(-1).axiom.checks, false);
  assert.match(reviewed.events.at(-1).findings[0], /operator/);
});

test('in-flight revisions can be cancelled and stale revisions become interrupted', async () => {
  const { store, budget } = memory();
  const access = createHostedProjectAccess({ auth, store });
  const coordinator = createHostedCoordinator({ access, budget, provider: {}, now: () => 100_000 });
  for (const [id, started] of [['running-revision', 99_000], ['stale-revision', 0]]) {
    await access.create('owner', { id, requestId: id, snapshot: {
      id, status: 'revising', stageStartedAt: new Date(started).toISOString(), events: [],
    } });
  }
  assert.equal((await coordinator.cancel('owner', 'running-revision')).status, 'cancelled');
  assert.equal((await coordinator.read('owner', 'stale-revision')).status, 'interrupted');
});
