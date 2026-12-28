const text = x => typeof x === 'string' && x.trim().length > 0;
const positive = n => Number.isSafeInteger(n) && n > 0;

function checkScope(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record) ||
      !['project', 'key', 'revision'].every(k => Object.hasOwn(record, k)) ||
      !text(record.project) || !text(record.key) || !positive(record.revision)) {
    throw new TypeError('Invalid evidence scope');
  }
}

// The trusted adapter supplies the source and complete upstream roots.
// This resolver can only detect dependencies that the adapter discloses.
export function resolveEvidence(request) {
  checkScope(request);
  const { project, key, revision, evidence, quorum } = request;
  if (!Array.isArray(evidence) || !positive(quorum)) throw new TypeError('Invalid evidence or quorum');

  const values = [], parent = [];
  const sources = new Map(), roots = new Map();
  function find(i) {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  function link(index, token, i) {
    if (index.has(token)) parent[find(i)] = find(index.get(token));
    else index.set(token, i);
  }

  for (const row of evidence) {
    checkScope(row);
    if (!['source', 'value', 'origins'].every(k => Object.hasOwn(row, k)) ||
        !text(row.source) || !text(row.value) || !Array.isArray(row.origins) ||
        !row.origins.length || !Array.from(row.origins).every(text)) {
      throw new TypeError('Invalid evidence row or origins');
    }
    if (row.project !== project || row.key !== key || row.revision !== revision) continue;
    const i = values.length;
    values.push(key === 'time' && /^[0-9]:[0-5][0-9]$/.test(row.value) ? '0' + row.value : row.value);
    parent.push(i);
    link(sources, row.source, i);
    for (const root of row.origins) link(roots, root, i);
  }

  // A late bridge can join earlier groups. Count votes only after all merges.
  const components = new Map();
  values.forEach((value, i) => {
    const group = find(i);
    if (!components.has(group)) components.set(group, value);
    else if (components.get(group) !== value) components.set(group, null);
  });
  const groups = [...components.values()];
  const counts = new Map();
  let leader = null, support = 0;
  for (const vote of groups) {
    if (vote === null) continue;
    const n = (counts.get(vote) ?? 0) + 1;
    counts.set(vote, n);
    if (n > support) { leader = vote; support = n; }
  }
  const value = support >= quorum && support * 2 > groups.length ? leader : null;
  return { value, groups, support };
}
