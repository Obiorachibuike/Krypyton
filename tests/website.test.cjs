// Website smoke tests (React + Vite app in website/): the landing
// page and documentation must be routed, cross-link, and every
// in-page anchor in the docs must resolve to a section.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SITE = path.resolve(__dirname, '..', 'website');

function read(rel) { return fs.readFileSync(path.join(SITE, rel), 'utf8'); }

test('website: React app routes landing <-> docs', () => {
  const app = read('src/App.jsx');
  assert.match(app, /path="\/"/, 'landing route');
  assert.match(app, /path="\/docs"/, 'docs route');
  const main = read('src/main.jsx');
  assert.match(main, /BrowserRouter/);
  const landing = read('src/pages/Landing.jsx');
  assert.match(landing, /to="\/docs"/, 'landing links to docs');
  const header = read('src/components/Header.jsx');
  assert.match(header, /to="\/docs#getting-started"/, 'header Get started deep-links docs');
  const docs = read('src/pages/Docs.jsx');
  assert.match(docs, /to="\/"/, 'docs links back to landing');
  assert.ok(fs.existsSync(path.join(SITE, 'package.json')), 'website package.json');
  assert.ok(fs.existsSync(path.join(SITE, 'vite.config.js')), 'vite config');
});

test('website: every docs anchor resolves to a section id', () => {
  const docs = read('src/pages/Docs.jsx');
  const ids = new Set([...docs.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));
  const anchors = [...docs.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
  assert.ok(anchors.length >= 20, `expected many doc anchors, got ${anchors.length}`);
  for (const a of anchors) assert.ok(ids.has(a), `missing section id #${a}`);
});

test('website: docs cover the language topics', () => {
  const docs = read('src/pages/Docs.jsx');
  for (const topic of [
    'Variables', 'Types', 'Operators', 'Strings', 'Control flow', 'Functions',
    'Arrays', 'Structs', 'Enums', 'Methods', 'Ownership', 'drop', 'Generics', 'Option',
    'Result', 'Refined', 'Capabilities', 'Concurrency', 'Built-in', 'CLI',
    'Backends', 'rotate',
  ]) {
    assert.ok(docs.includes(topic), `docs missing topic: ${topic}`);
  }
});
