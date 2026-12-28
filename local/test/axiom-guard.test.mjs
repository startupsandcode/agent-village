import assert from 'node:assert/strict';
import test from 'node:test';
import { artifactDigest, renderArtifact } from '../artifact.mjs';
import { guardReview, assertRelease } from '../../office/lib/axiom-guard.mjs';

const ok = { approved: true, summary: 'All criteria met.', findings: [] };
function fixture(body = 'Walk in today.') {
  const files = renderArtifact({ title: 'Workshop', theme: 'forest', sections: [
    { type: 'hero', heading: 'Learn', body, actionText: 'Details' },
    { type: 'text', heading: 'Venue', body: 'The gallery' },
  ] });
  const project = { id: 'gallery', goal: 'Describe the workshop.', answer: 'Keep it concise.',
    status: 'reviewed', artifact: { sha256: files.sha256 }, events: [] };
  return { project, files };
}
function record(project, files) {
  const review = guardReview(project, files, ok);
  project.events.push({ agent: 'Quinn', type: 'review', message: review.summary,
    findings: review.findings, reviewedSha256: files.sha256, axiom: review.axiom });
}

test('release requires two current checks for this project, revision and artifact', () => {
  const { project, files } = fixture();
  const verdict = guardReview(project, files, ok);
  assert.deepEqual(verdict.axiom, { policy: 'v4-adaptive', project: 'gallery', revision: 1,
    sha256: files.sha256, quorum: 2, checks: true, quinn: true, approved: true });
  assert.equal(verdict.approved, true);
  assert.notEqual(verdict.findings, ok.findings);
  record(project, files);
  assert.doesNotThrow(() => assertRelease(project, { html: Buffer.from(files.html), css: Buffer.from(files.css) }));
  assert.throws(() => assertRelease({ ...project, id: 'other' }, files), /Release held/);
  assert.throws(() => assertRelease({ ...project, revisionCount: 1 }, files), /Release held/);
  assert.throws(() => assertRelease({ ...project, status: 'blocked' }, files), /Release held/);
  assert.throws(() => assertRelease(project, { ...files, css: files.css + ' ' }), /Release held/);
});

test('unavailable, contradictory or negative review holds even a passing site', () => {
  const { project, files } = fixture();
  for (const review of [undefined, { ...ok, findings: ['Goal missing.'] }, { ...ok, approved: false, summary: 'No hours given.' },
    { ...ok, findings: null }, { ...ok, approved: 'yes' }]) {
    const verdict = guardReview(project, files, review);
    assert.equal(verdict.approved, false);
    assert.equal(verdict.axiom.quinn, false);
    assert.ok(verdict.findings.length);
  }
  assert.equal(guardReview({ ...project, id: '' }, files, ok).approved, false);
  assert.equal(guardReview(project, null, ok).approved, false);
});

test('fresh static checks can veto Quinn even with matching digest', () => {
  const { project, files } = fixture();
  files.html += '<script></script>';
  project.artifact.sha256 = artifactDigest(files.html, files.css);
  const review = guardReview(project, files, ok);
  assert.equal(review.approved, false);
  assert.equal(review.axiom.checks, false);
  assert.match(review.findings[0], /static site/);
});

function operatorPrices(t) {
  const previous = process.env.VILLAGE_CONFIRMED_PRICES;
  t.after(() => {
    if (previous === undefined) delete process.env.VILLAGE_CONFIRMED_PRICES;
    else process.env.VILLAGE_CONFIRMED_PRICES = previous;
  });
  return table => { process.env.VILLAGE_CONFIRMED_PRICES = JSON.stringify(table); };
}

test('prices must appear as complete explicit amounts in direct owner inputs and a separate operator list', t => {
  const configure = operatorPrices(t);
  for (const value of ['$.99', 'CHF 500', 'NZD 500', '$5', '€39.90', '99 dollars', '12GBP', 'USD19', '£1,250', '₹399', '$5 million', '$1 800', 'US$500', '$-20', '€１２３']) {
    const { project, files } = fixture(`Tickets cost ${value}.`);
    configure({ gallery: {1: [`Tickets cost ${value}.`]} });
    project.goal += ' Compare $50 and $500.';
    project.plan = { summary: value };
    project.domainProfile = { rules: value };
    const verdict = guardReview(project, files, ok);
    assert.equal(verdict.approved, false, value);
    assert.match(verdict.findings[0], /prices/);
    project.answer += ` Tickets cost ${value}.`;
    assert.equal(guardReview(project, files, ok).approved, true, value);
    record(project, files);
    configure({ gallery: [] });
    assert.throws(() => assertRelease(project, files), /Release held/);
    configure({ gallery: {1: [`Tickets cost ${value}.`]} });
    project.answer = '';
    assert.throws(() => assertRelease(project, files), /Release held/);
  }
  const { project, files } = fixture('Adults $50, children $25.');
  configure({ gallery: {1: ['Adults $50, children $25.']} });
  project.goal = 'Show $50.';
  assert.equal(guardReview(project, files, ok).approved, false);
  project.goal += ' Children $25.';
  assert.equal(guardReview(project, files, ok).approved, true);
});

test('operator confirmation must be present, valid and project-specific only for priced sites', t => {
  const configure = operatorPrices(t);
  const { project, files } = fixture('Adult $50, youth $35');
  project.answer = 'Adult $50, youth $35';
  const plain = fixture();
  function held() {
    const verdict = guardReview(project, files, ok);
    assert.equal(verdict.approved, false);
    assert.match(verdict.findings[0], /operator/);
    assert.equal(guardReview(plain.project, plain.files, ok).approved, true);
  }
  delete process.env.VILLAGE_CONFIRMED_PRICES;
  held();
  process.env.VILLAGE_CONFIRMED_PRICES = '{invalid';
  held();
  for (const table of [null, [], { wrong: ['$50', '$35'] }, { gallery: '$50' }, { gallery: ['$50', '$35', null] },
    { gallery: ['$50', '$35', 'bad'] }, { gallery: ['$50'] }, { gallery: ['$50', '$350'] }]) {
    configure(table);
    held();
  }
  configure({ gallery: {1: ['Adult $50, youth $35']} });
  assert.equal(guardReview(project, files, ok).approved, true);
});

test('legacy approvals require a matching clean review and fresh checks, even after status is restored', () => {
  const { project, files } = fixture();
  assert.throws(() => assertRelease(project, files), /Release held/);
  record(project, files);
  const event = project.events[0];
  delete event.axiom;
  project.events.push({ agent: 'System', type: 'restore' });
  assert.doesNotThrow(() => assertRelease(project, files));
  for (const patch of [{ type: 'blocked' }, { reviewedSha256: 'a'.repeat(64) }, { findings: ['Fix this'] },
    { findings: undefined }, { type: 'error' }, { axiom: null }]) {
    assert.throws(() => assertRelease({ ...project, events: [event, { ...event, ...patch }] }, files), /Release held/);
  }
});

test('a price cannot switch items or cross revisions, use an ambiguous range or conceal digits',t=>{
  const configure=operatorPrices(t);
  configure({gallery:{1:['Adults $50, kids $25.', '$5']}});
  for(const text of ['Adults $25, kids $50.', '$5–50','$5 to 50','$5\u200b00']){
    const {project,files}=fixture(text);
    project.answer='Adults $50, kids $25. Or $5.';
    assert.equal(guardReview(project,files,ok).approved,false,text);
  }
  const {project,files}=fixture('Adults $50, kids $25.');
  project.answer='Adults $50, kids $25.';
  project.artifact.axiomPolicy='v4-adaptive';
  record(project,files);
  assert.doesNotThrow(()=>assertRelease(project,files));
  delete project.events[0].axiom;
  assert.throws(()=>assertRelease(project,files), /Release held/);
  project.revisionCount=1;
  assert.equal(guardReview(project,files,ok).approved,false);
});
