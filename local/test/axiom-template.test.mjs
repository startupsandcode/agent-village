import test from 'node:test';
import assert from 'node:assert/strict';
import { compactSite, expandSite } from '../../office/lib/axiom-template.mjs';
import { renderArtifact } from '../../office/lib/static-site.mjs';

const title = 'Ink & "Type" <studio> &lt;';
const copy = "A's & B’s\n<section class=\"hero\">\r\n&#39; > café";
const sections = [
  { type: 'hero', heading: 'Try & see', body: copy, actionText: 'Tools + paper' },
  { type: 'text', heading: 'Hours', body: '09:05\n10:15' },
  { type: 'cards', heading: 'Tools', items: [
    { title: 'Brush', body: copy }, { title: '<pen>', body: 'A|B' },
  ] },
  { type: 'faq', heading: 'Questions?', items: [
    { question: 'When?', answer: '9am' }, { question: 'What?', answer: copy },
  ] },
  { type: 'cta', heading: 'Next', body: 'Visit' },
];
const hero = ['h', 'Try & see', copy, 'Tools + paper'];
const text = ['t', 'Hours', '09:05\n10:15'];

test('every theme and section round-trips with literal entities, punctuation and newlines', () => {
  for (const theme of ['forest', 'ocean', 'sunrise', 'slate']) {
    const site = { theme, title, sections };
    const artifact = renderArtifact(site);
    const tuple = compactSite(artifact.html, artifact.css);
    assert.deepEqual(tuple, [theme, title, hero, text,
      ['c', 'Tools', ['Brush', copy], ['<pen>', 'A|B']],
      ['f', 'Questions?', ['When?', '9am'], ['What?', copy]],
      ['a', 'Next', 'Visit'],
    ]);
    const restored = expandSite(JSON.parse(JSON.stringify(tuple)));
    assert.deepEqual(restored, site);
    assert.deepEqual(renderArtifact(restored), artifact);
  }
});

test('any change outside renderer output prevents compaction', () => {
  const { html, css } = renderArtifact({ theme: 'slate', title, sections });
  for (const changed of [
    null, '', html.trimEnd(), html.replace('eyebrow', 'caption'),
    html.replace('href="#section-1"', 'href="#section-2"'),
    html.replace('Try &amp;', 'Try &#38;'), html.replace('<summary>', '<strong>'),
    html.replace('section-text', 'section-other'), html.replace('>Visit<', '> <'),
    html.replace('</main>', '<!-- hidden --></main>'),
  ]) assert.equal(compactSite(changed, css), null);
  assert.equal(compactSite(html, css + '\n'), null);
  assert.equal(compactSite(html, undefined), null);
});

test('expansion rejects malformed and surplus fields, bad order and renderer violations', () => {
  const pair = ['one', 'two'];
  for (const tuple of [
    null, {}, [], ['slate', title, hero], [['slate'], title, hero, text],
    ['unknown', title, hero, text], ['slate', title, text, hero],
    ['slate', title, hero, hero], ['slate', title, hero, text, text, text, text, text, text],
    ['slate', title, [...hero, 'extra'], text], ['slate', title, hero.slice(0, 3), text],
    ...[
      null, {}, 'tab', ['x', 'h', 'b'], [...text, 'extra'], ['a', 'h', 'b', 'extra'],
      ['t', 'h', ' '], ['t', 'h', 1], ['a', 'h', 'x'.repeat(601)],
      ['c', 'h', pair], ['c', 'h', pair, pair, pair, pair, pair],
      ['f', 'h', pair, ['only']], ['c', 'h', pair, [...pair, 'extra']],
      ['c', 'h', 'ab', pair], ['f', 'h', pair, [null, 'answer']],
    ].map(row => ['slate', title, hero, row]),
  ]) assert.throws(() => expandSite(tuple), /Invalid/);
});
