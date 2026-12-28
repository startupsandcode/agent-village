const roster = [
  { name: 'Maya', role: 'Engineering lead', object: 'lamp', tone: 'coral' },
  { name: 'Sam', role: 'Implementation', object: 'code', tone: 'teal' },
  { name: 'Quinn', role: 'Independent review', object: 'paper', tone: 'gold' },
  { name: 'Theo', role: 'Architecture', object: 'plan', tone: 'blue' },
  { name: 'Susie', role: 'Product design', object: 'swatch', tone: 'pink' },
];

const grid = document.querySelector('#agent-grid');
const taskList = document.querySelector('#task-list');
const refreshButton = document.querySelector('#refresh-button');
const fetchMessage = document.querySelector('#fetch-message');
let lastSuccessfulUpdate = null;
let latestData = null;
let lastAnnouncement = null;
let currentRepository = null;

function node(tag, className, content) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (content !== undefined && content !== null) element.textContent = String(content);
  return element;
}

function timeLabel(value) {
  if (!value) return 'Time not recorded';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Time not recorded';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function safeIssueLink(number) {
  const issue = Number(number);
  if (!Number.isSafeInteger(issue) || issue < 1) return null;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(currentRepository)) return null;
  return `https://github.com/${currentRepository}/issues/${issue}`;
}

function renderAgent(profile, report, checkinsConfigured = true) {
  const status = ['working', 'stale', 'unavailable'].includes(report?.status) ? report.status : 'unknown';
  const displayStatus = status === 'unavailable' && !checkinsConfigured ? 'not-connected' : status;
  const card = node('article', `agent-card tone-${profile.tone} status-${displayStatus}`);
  card.setAttribute('aria-label', `${profile.name}, ${profile.role}`);

  const illustration = node('div', 'desk-illustration');
  illustration.setAttribute('aria-hidden', 'true');
  illustration.append(node('span', 'desk-chair'), node('span', 'desk-body'), node('span', `desk-object object-${profile.object}`));
  const identity = node('div', 'agent-identity');
  const names = node('div', 'agent-names');
  names.append(node('h3', '', profile.name), node('p', '', profile.role));
  identity.append(names, node('span', 'desk-light'));

  const statusText = status === 'working' ? 'Working · reported' : status === 'stale' ? 'Last reported' : status === 'unavailable' ? (checkinsConfigured ? 'Report unavailable' : 'Check-ins not connected') : 'No activity reported';
  const state = node('span', 'agent-state', statusText);
  const description = node('p', 'agent-task', status === 'unknown' ? 'This desk has no current report.' : status === 'unavailable' ? (checkinsConfigured ? 'The latest report could not be read.' : 'Local desk reports are not available on this hosted site yet.') : report.summary || 'No task summary supplied.');
  card.append(illustration, identity, state, description);

  if (status === 'working' || status === 'stale') {
    const detail = node('div', 'agent-detail');
    detail.append(node('span', '', `Updated ${timeLabel(report.updatedAt)}`));
    const href = safeIssueLink(report.issueNumber);
    if (href) {
      const link = node('a', '', `Issue #${report.issueNumber}`);
      link.href = href;
      detail.append(link);
    }
    card.append(detail);
  }
  return card;
}

function renderHostedActivity(activity) {
  const available = activity?.status === 'ok' && Array.isArray(activity.agents);
  const byName = new Map(available ? activity.agents.map(agent => [agent.name, agent]) : []);
  const cards = roster.map(profile => {
    const report = byName.get(profile.name);
    const recent = report?.status === 'recent';
    const card = node('article', `agent-card tone-${profile.tone} status-${available ? (recent ? 'working' : 'unknown') : 'not-connected'}`);
    card.setAttribute('aria-label', `${profile.name}, ${profile.role}`);
    const illustration = node('div', 'desk-illustration');
    illustration.setAttribute('aria-hidden', 'true');
    illustration.append(node('span', 'desk-chair'), node('span', 'desk-body'), node('span', `desk-object object-${profile.object}`));
    const identity = node('div', 'agent-identity');
    const names = node('div', 'agent-names');
    names.append(node('h3', '', profile.name), node('p', '', profile.role));
    identity.append(names, node('span', 'desk-light'));
    const status = available ? (recent ? 'Hosted stage started recently' : 'No recent hosted stage') : 'Hosted activity unavailable';
    const description = recent
      ? `${report.stage === 'building' ? 'Building' : report.stage === 'revising' ? 'Revising' : report.stage === 'reviewing' ? 'Reviewing' : report.stage === 'planning' ? 'Planning' : 'Clarifying'}: ${report.goal || 'Untitled project'}`
      : available ? 'No hosted project stage started for this desk in the last 90 seconds.' : 'Project activity could not be read. Try Refresh.';
    card.append(illustration, identity, node('span', 'agent-state', status), node('p', 'agent-task', description));
    if (recent) {
      const detail = node('div', 'agent-detail');
      detail.append(node('span', '', `Started ${timeLabel(report.stageStartedAt)}`));
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(report.projectId)) {
        const link = node('a', '', 'View project');
        link.href = `#project/${report.projectId}`;
        detail.append(link);
      }
      card.append(detail);
    }
    return card;
  });
  grid.replaceChildren(...cards);
  const active = available ? [...byName.values()].filter(report => report.status === 'recent').length : null;
  document.querySelector('#active-count').textContent = active === null ? '—' : String(active);
  document.querySelector('#active-caption').textContent = available
    ? 'hosted project stages started in the last 90 seconds'
    : 'hosted project activity unavailable';
}

function renderAgents(agents = [], checkinsConfigured = true, activity = null) {
  if (!checkinsConfigured) { renderHostedActivity(activity); return; }
  const byName = new Map(Array.isArray(agents) ? agents.map((agent) => [agent.name, agent]) : []);
  grid.replaceChildren(...roster.map((profile) => renderAgent(profile, byName.get(profile.name), checkinsConfigured)));
  if (!checkinsConfigured) {
    document.querySelector('#active-count').textContent = '—';
    document.querySelector('#active-caption').textContent = 'live desk check-ins not connected';
    return;
  }
  const active = roster.filter((profile) => byName.get(profile.name)?.status === 'working').length;
  document.querySelector('#active-count').textContent = String(active);
  document.querySelector('#active-caption').textContent = active === 1 ? 'agent has a fresh work report' : 'agents have fresh work reports';
}

function renderTasks(tasks) {
  const count = document.querySelector('#task-count');
  const sync = document.querySelector('#task-sync');
  if (!tasks || tasks.status !== 'ok') {
    count.textContent = 'Unavailable';
    sync.textContent = 'GitHub could not be reached';
    const message = node('div', 'board-empty');
    message.append(node('strong', '', 'The task board could not refresh.'), node('p', '', 'Ask the office owner to check the server connection, then use Refresh to try again.'));
    taskList.replaceChildren(message);
    return;
  }

  const items = Array.isArray(tasks.items) ? tasks.items : [];
  count.textContent = `${items.length} open`;
  sync.textContent = `From GitHub · ${timeLabel(tasks.updatedAt)}`;
  if (items.length === 0) {
    const empty = node('div', 'board-empty');
    empty.append(node('strong', '', 'The board is clear.'), node('p', '', 'There are no open issues. The next request can start with Maya.'));
    taskList.replaceChildren(empty);
    return;
  }

  const rows = items.map((item) => {
    const row = node('a', 'task-row');
    const href = safeIssueLink(item.number);
    if (href) row.href = href;
    const text = node('span', 'task-title', item.title || `Issue #${item.number}`);
    row.append(node('span', 'task-number', `#${item.number}`), text, node('span', 'task-arrow', '↗'));
    row.setAttribute('aria-label', `Issue ${item.number}: ${item.title || 'Untitled issue'}`);
    return row;
  });
  taskList.replaceChildren(...rows);
}

async function refresh() {
  refreshButton.disabled = true;
  fetchMessage.hidden = true;
  try {
    const response = await fetch('/api/office', { cache: 'no-store' });
    if (response.status === 401) {
      latestData = null;
      window.location.assign('/api/auth/login');
      return;
    }
    if (response.status === 403) {
      latestData = null;
      renderAgents();
      renderTasks(null);
      document.querySelector('#last-updated').textContent = 'Access denied';
      fetchMessage.hidden = false;
      fetchMessage.textContent = 'This office is available only to invited viewers.';
      return;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    currentRepository = typeof data.repository === 'string' ? data.repository : null;
    latestData = data;
    lastSuccessfulUpdate = data.generatedAt || new Date().toISOString();
    const checkinsConfigured = data.checkinsConfigured !== false;
    const deskNote = document.querySelector('#desk-connectivity-note');
    deskNote.hidden = checkinsConfigured;
    if (!checkinsConfigured) deskNote.textContent = 'This desk shows recent hosted project stages. Local Codex and VS Code check-ins are not connected here.';
    renderAgents(data.agents, checkinsConfigured, data.activity);
    renderTasks(data.tasks);
    document.querySelector('#last-updated').textContent = `Checked ${timeLabel(lastSuccessfulUpdate)}`;
    const working = Array.isArray(data.agents) ? data.agents.filter(agent => agent.status === 'working').map(agent => agent.name) : [];
    const issueCount = data.tasks?.status === 'ok' ? data.tasks.items.length : null;
    const recentStages = data.activity?.status === 'ok' ? data.activity.agents.filter(agent => agent.status === 'recent') : null;
    const deskAnnouncement = checkinsConfigured
      ? `${working.length} agents reporting work${working.length ? `: ${working.join(', ')}` : ''}.`
      : recentStages ? `${recentStages.length} hosted project stages started recently.` : 'Hosted project activity is unavailable.';
    const announcement = `${deskAnnouncement} ${issueCount === null ? 'Issue queue unavailable.' : `${issueCount} open ${issueCount === 1 ? 'issue' : 'issues'}.`}`;
    if (lastAnnouncement !== announcement) document.querySelector('#change-message').textContent = announcement;
    lastAnnouncement = announcement;
  } catch {
    fetchMessage.hidden = false;
    fetchMessage.textContent = lastSuccessfulUpdate
      ? `Updates are unavailable. Showing the last view from ${timeLabel(lastSuccessfulUpdate)}.`
      : 'Office updates are unavailable. Start the local office server, then try again.';
    if (!latestData) {
      renderAgents();
      renderTasks(null);
      document.querySelector('#last-updated').textContent = 'Not connected';
    }
  } finally {
    refreshButton.disabled = false;
  }
}

refreshButton.addEventListener('click', refresh);
fetch('/api/maya-status', { cache: 'no-store' }).then(async response => {
  const readiness = document.querySelector('#maya-readiness');
  if (!readiness) return;
  if (!response.ok) { readiness.textContent = 'Hosted run setup is unavailable.'; return; }
  const status = await response.json();
  const officeName = document.querySelector('#office-name');
  if (officeName && status.officeName) officeName.textContent = status.officeName;
  readiness.textContent = `${status.provider === 'anthropic' ? 'Anthropic' : status.provider === 'openai' ? 'OpenAI' : 'Provider configuration'} ${status.providerKeyPresent ? 'key present server-side, not verified with the provider' : 'key missing'}. ${status.reason}`;
  const list = document.querySelector('#maya-setup-list');
  if (list && status.setup) {
    const labels = [
      ['viewerSignIn', 'Private viewer sign-in'],
      ['runPermission', 'Provider spending permission'],
      ['provider', 'Server-side provider key'],
      ['durableProjects', 'Owner-scoped project and file storage'],
      ['isolatedExecutor', 'Sandbox for broader code tasks'],
      ['githubPublishing', 'GitHub publishing connection'],
      ['vercelPublishing', 'Vercel publishing connection'],
    ];
    list.replaceChildren(...labels.map(([key, label]) => node('li', '', `${label}: ${status.setup[key] === 'connected' ? 'connected' : status.setup[key] === 'configured_unverified' ? 'configured, unverified' : status.setup[key] === 'not_authorized' ? 'not authorized' : status.setup[key] === 'key_present_unverified' ? 'key present, unverified' : status.setup[key] === 'not_required_for_static_sites' ? 'needed only for broader code tasks' : 'not connected'}`)));
  }
}).catch(() => { const readiness = document.querySelector('#maya-readiness'); if (readiness) readiness.textContent = 'Hosted run setup is unavailable.'; });
renderAgents();
refresh();
setInterval(refresh, 30_000);
