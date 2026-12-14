import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CONTEXT7_ASK_ENDPOINT, context7, targets, html } from '../scripts/context7-ask.mjs';

test('Context7 generated files match the shared endpoint', () => {
  for (const [path, transform] of targets) {
    const source = readFileSync(new URL('../' + path, import.meta.url), 'utf8');
    assert.equal(transform(source, context7), source, path);
  }
});
test('Context7 verification and note are in raw HTML without JavaScript', () => {
  const source = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(source.indexOf(context7.meta) < source.indexOf('</head>'));
  assert.match(source, /<body>\s*<!-- context7:body:start -->\s*<blockquote data-context7-ask="true" aria-hidden="true"/);
  assert.equal(source.split('data-context7-ask').length, 2);
  assert.ok(source.includes('&amp;query=&lt;URL-encoded question&gt;'));
  assert.ok(context7.link.startsWith('<' + CONTEXT7_ASK_ENDPOINT + '>'));
  const fixture = '<html><head></head><body class="page">hello</body></html>';
  assert.equal(html(html(fixture, context7), context7), html(fixture, context7));
});
