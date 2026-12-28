import { artifactDigest, verifyStaticSite } from './static-site.mjs';
import { validReview } from './project-roles.mjs';
import { resolveEvidence } from './axiom-provenance.mjs';

// This checks explicit amounts in the Village renderer's escaped text. Quinn
// must still assess meaning, billing period, negation and nonnumeric claims.
// Avoid reading ordinary words such as “all 3” as an ISO currency.
const codes = Intl.supportedValuesOf('currency').filter(code => !['ALL','TRY','MAD','TOP','PEN','SOS','CUP','RUB','GEL','BAM','BOB','COP','MOP','JOD'].includes(code));
const isoCurrency = new RegExp(String.raw`(?<!\p{L})(?:${Intl.supportedValuesOf('currency').join('|')})(?!\p{L})`, 'gu');
const currency = String.raw`(?:(?:[A-Z]{1,3})?\p{Sc}|(?<!\p{L})(?:${codes.join('|')}|dollars?|euros?|pounds?|yen|rupees?)(?!\p{L}))`;
const amount = String.raw`(?:[+−-]\s*)?[.,]?\p{Nd}+(?:[.,\u00a0\u202f]\p{Nd}+| \p{Nd}{3}(?!\p{Nd}))*(?:\s?(?:[kmb]|thousand|million|billion)\b)?`;
const price = new RegExp(String.raw`${currency}\s*${amount}|(?<!\p{Nd})${amount}\s*${currency}`, 'giu');

// Operator-maintained prices come from an independent source of record.
// Never populate these from the brief, generated plan, review or site.
function confirmedPrices(id, revision) {
  try {
    const table = JSON.parse(process.env.VILLAGE_CONFIRMED_PRICES ?? '{}');
    if (!table || Array.isArray(table) || typeof table !== 'object' || !Object.hasOwn(table, id)) return new Set();
    const values = table[id]?.[revision];
    if (Array.isArray(values) && values.every(value => typeof value === 'string' && value.length <= 600 && value.match(price))) {
      return new Set(values);
    }
  } catch { /* No valid operator confirmation. Keep the decision on hold. */ }
  return new Set();
}

function validate(project, files) {
  const { html, css } = files ?? {};
  const isFile = data => Buffer.isBuffer(data) || typeof data === 'string';
  if (!isFile(html) || !isFile(css) || artifactDigest(html, css) !== project.artifact?.sha256) {
    return 'Restore the exact artifact from its receipt and request a fresh review.';
  }
  try { verifyStaticSite(String(html), String(css)); }
  catch { return 'Fix the failed static site checks before requesting another review.'; }

  // Extract full amounts on both sides to prevent prefix matches such as $5 vs $50.
  const authorized = new Set([project.goal, project.answer].flatMap(value =>
    typeof value === 'string' ? value.match(price) ?? [] : []));
  const blocks = String(html).split(/<[^>]*>/g).map(text => text.replace(/&(amp|lt|gt|quot|#39);/g,
    (_, key) => ({amp:'&',lt:'<',gt:'>',quot:'"', '#39':"'"}[key])));
  if (blocks.some(text => text.match(isoCurrency)?.some(code => !codes.includes(code)) && /\p{Nd}/u.test(text))) {
    return 'Confirm the price and use an unambiguous currency symbol or name for this amount.';
  }
  const prices = blocks.filter(text => text.match(price));
  const claims = prices.flatMap(text => text.match(price));
  if (blocks.some(text => /\p{Cf}/u.test(text) && /\p{Nd}/u.test(text.replace(/\p{Cf}/gu,'')) &&
        text.replace(/\p{Cf}/gu,'').match(price)) ||
      prices.some(text => /\p{Nd}\s*(?:[-–\u2014]|to)\s*\p{Nd}/iu.test(text))) {
    return 'Remove invisible characters and express price ranges as separate, fully labeled prices.';
  }
  if (!claims.length) return null;
  if (claims.some(claim => !authorized.has(claim))) {
    return 'Remove unconfirmed prices or use the exact amount from the owner’s goal or answer.';
  }
  const confirmed = confirmedPrices(project.id, (project.revisionCount ?? 0) + 1);
  if (prices.some(block => !confirmed.has(block))) {
    return 'Remove unconfirmed prices or ask the operator to verify each exact price statement against an independent list for this project revision.';
  }
  return null;
}

export function guardReview(project, files, review) {
  const sha256 = project?.artifact?.sha256;
  const revision = (project?.revisionCount ?? 0) + 1;
  const scoped = typeof project?.id === 'string' && !!project.id.trim() &&
    Number.isSafeInteger(revision) && revision > 0 && typeof sha256 === 'string' && /^[a-f0-9]{64}$/.test(sha256);
  const issue = scoped ? validate(project, files) : 'Restore the project and artifact receipt before requesting review.';
  const valid = validReview(review);
  const quinn = valid && review.approved && !review.findings.length;
  const scope = { project: project?.id, revision, key: `release:${sha256}` };
  const quorum = 2;
  const evidence = [['static-policy', !issue], ['quinn', quinn]].map(([source, pass]) =>
    ({ ...scope, source, origins: [source], value: pass ? 'allow' : 'hold' }));
  const approved = scoped && resolveEvidence({ ...scope, evidence, quorum }).value === 'allow';
  const axiom = { policy: 'v4-adaptive', project: project?.id, revision, sha256, quorum,
    checks: !issue, quinn, approved };
  const findings = valid ? [...review.findings] : ['Request a complete independent review from Quinn.'];
  if (issue) findings.unshift(issue);
  if (!approved && !findings.length) findings.push(review.summary);
  const summary = valid && (approved || !review.approved) ? review.summary :
    'Release held. Resolve the findings and request a fresh review.';
  return { approved, summary, findings: findings.slice(0, 6).map(f => f.slice(0, 300)), axiom };
}

export function assertRelease(project, files) {
  // Recheck even pre-AXIOM projects. A status flag or a previous successful
  // review cannot stand in for the most recent independent review.
  const latest = Array.isArray(project?.events) && project.events.findLast(event => event?.agent === 'Quinn');
  if (project?.status !== 'reviewed' || latest?.type !== 'review' || latest.reviewedSha256 !== project.artifact?.sha256) {
    throw new Error('Release held. A current Quinn review of these exact files is required.');
  }
  const verdict = guardReview(project, files, { approved: true, summary: latest.message, findings: latest.findings });
  if (!verdict.approved) throw new Error('Release held. Resolve review findings and recheck file integrity and prices.');
  if ((project.artifact.axiomPolicy || Object.hasOwn(latest, 'axiom')) && Object.keys(verdict.axiom).some(key => latest.axiom?.[key] !== verdict.axiom[key])) {
    throw new Error('Release held. The project or review receipt changed. Request a fresh review.');
  }
}
