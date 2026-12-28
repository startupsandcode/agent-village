import { renderArtifact } from './static-site.mjs';

const themes = new Map(['forest', 'ocean', 'sunrise', 'slate'].map(theme => {
  const { css } = renderArtifact({ theme, title: 'T', sections: [
    { type: 'hero', heading: 'H', body: 'B', actionText: 'A' },
    { type: 'text', heading: 'H', body: 'B' },
  ] });
  return [css, theme];
}));

const entities = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };
function decode(text) {
  // Decode once so literal entity text such as "&lt;" survives.
  return text.replace(/&(amp|lt|gt|quot|#39);/g, (_, name) => entities[name]);
}

function readSection(fragment) {
  const type = fragment.match(/class="(?:section-)?(hero|text|cta|cards|faq)"/)?.[1];
  const fields = Array.from(fragment.matchAll(/>([^<]+)<\//g), match => decode(match[1]));
  if (type === 'hero') return ['h', ...fields];
  if (type === 'text') return ['t', ...fields];
  if (type === 'cta') return ['a', ...fields];
  if (type !== 'cards' && type !== 'faq') throw Error('Unknown section');
  const row = [type === 'cards' ? 'c' : 'f', fields[0]];
  for (let i = 1; i < fields.length; i += 2) row.push(fields.slice(i, i + 2));
  return row;
}

function unpackSection(row) {
  if (!Array.isArray(row)) throw Error('Invalid section tuple');
  const [tag, heading, ...values] = row;
  if (tag === 'h' && values.length === 2) return { type: 'hero', heading, body: values[0], actionText: values[1] };
  if ((tag === 't' || tag === 'a') && values.length === 1) {
    return { type: tag === 't' ? 'text' : 'cta', heading, body: values[0] };
  }
  if (tag !== 'c' && tag !== 'f') throw Error('Invalid section tuple');
  const items = values.map(pair => {
    if (!Array.isArray(pair) || pair.length !== 2) throw Error('Invalid item tuple');
    return tag === 'c' ? { title: pair[0], body: pair[1] } : { question: pair[0], answer: pair[1] };
  });
  return { type: tag === 'c' ? 'cards' : 'faq', heading, items };
}

function unpack(tuple) {
  if (!Array.isArray(tuple) || typeof tuple[0] !== 'string') throw Error('Invalid site tuple');
  const [theme, title, ...rows] = tuple;
  return { theme, title, sections: rows.map(unpackSection) };
}

export function expandSite(tuple) {
  const site = unpack(tuple);
  renderArtifact(site); // Keep section order, count and content limits in one place.
  return site;
}

export function compactSite(html, css) {
  const theme = themes.get(css);
  if (!theme || typeof html !== 'string') return null;
  const [head, ...sections] = html.split('<section ');
  const title = head.match(/<title>([^<]+)<\/title>/)?.[1];
  if (!title) return null;
  try {
    const tuple = [theme, decode(title), ...sections.map(readSection)];
    // Extraction only proposes a tuple. Both complete files must match.
    const rendered = renderArtifact(unpack(tuple));
    return rendered.html === html && rendered.css === css ? tuple : null;
  } catch {
    return null;
  }
}
