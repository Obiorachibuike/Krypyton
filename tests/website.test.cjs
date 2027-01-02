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
  assert.match(header, /to="\/#roadmap"/, 'header links to the roadmap section');
  assert.match(landing, /"\/docs#methods"/, 'landing Learn grid links to the methods docs');
  assert.match(landing, /"\/docs#variables"/, 'landing Learn grid links to the variables docs');
  assert.doesNotMatch(landing, /STATICTALLY/, 'no STATICTALLY typo on the landing page');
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

// --- snippet execution: every CodeCard example must run as documented ---
// The docs promise "examples you can run"; this test enforces it by
// extracting each literal code/output pair from the JSX and executing
// the code in the real interpreter.
const kr = require('../dist/index.js');
const os = require('node:os');

function scanLiteral(src, i) {
  const q = src[i];
  let j = i + 1;
  while (j < src.length) {
    const c = src[j];
    if (c === '\\') { j += 2; continue; }
    if (q === '`' && c === '$' && src[j + 1] === '{') throw new Error('template interpolation');
    if (c === q) return { literal: src.slice(i, j + 1), end: j + 1 };
    j++;
  }
  throw new Error('unterminated string literal');
}
function evalLiteral(lit) { return Function('"use strict"; return (' + lit + ');')(); }

// Extract <CodeCard ... /> tags whose code/output props are string literals.
function extractCards(src) {
  const cards = [];
  let idx = 0;
  while (true) {
    const start = src.indexOf('<CodeCard', idx);
    if (start < 0) break;
    let i = start + 9, depth = 0, end = -1;
    while (i < src.length) {
      const c = src[i];
      if (c === '"' || c === "'" || c === '`') { i = scanLiteral(src, i).end; continue; }
      if (c === '{') depth++;
      else if (c === '}') depth--;
      else if (c === '/' && src[i + 1] === '>' && depth === 0) { end = i; break; }
      i++;
    }
    assert.ok(end >= 0, 'unterminated CodeCard tag');
    const tag = src.slice(start, end);
    const card = {};
    const tm = tag.match(/title="([^"]*)"/);
    if (tm) card.title = tm[1];
    for (const prop of ['code', 'output']) {
      const pm = new RegExp(prop + '=\\{').exec(tag);
      if (!pm) continue;
      let k = pm.index + pm[0].length;
      while (/\s/.test(tag[k])) k++;
      assert.ok(tag[k] === '"' || tag[k] === "'" || tag[k] === '`',
        `CodeCard ${card.title || '?'}: prop ${prop} is not a string literal`);
      card[prop] = evalLiteral(scanLiteral(tag, k).literal);
    }
    cards.push(card);
    idx = end + 2;
  }
  return cards;
}

function runSnippet(code) {
  return kr.interpretWithStats(new kr.Parser(kr.tokenize(code)).parse()).output;
}

test('website: every Docs.jsx example runs with its documented output', () => {
  const cards = extractCards(read('src/pages/Docs.jsx'));
  const byTitle = new Map();
  for (const c of cards) if (c.title && c.code !== undefined) byTitle.set(c.title, c.code);
  let verified = 0;
  for (const card of cards) {
    if (card.title === 'terminal') continue; // shell commands, not Krypton
    const name = card.title || '(untitled)';
    assert.ok(card.code !== undefined, `${name}: CodeCard without literal code in Docs.jsx`);
    if (/^\s*import\s+"/.test(card.code)) {
      // Multi-file example: materialize sibling .kr cards, load for real.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krdocs-'));
      for (const [file, code] of byTitle) {
        if (file.endsWith('.kr')) fs.writeFileSync(path.join(dir, file), code);
      }
      const prog = kr.loadProgramFromFile(path.join(dir, name));
      const got = kr.interpretWithStats(prog).output.join('\n');
      assert.equal(got, card.output ?? '', `${name}: output mismatch`);
    } else if (card.output !== undefined) {
      assert.equal(runSnippet(card.code).join('\n'), card.output, `${name}: output mismatch`);
    } else {
      // Definition-only card (e.g. mathlib.kr): must at least parse + check.
      kr.checkProgram(new kr.Parser(kr.tokenize(card.code)).parse());
    }
    verified++;
  }
  assert.ok(verified >= 28, `expected >=28 verified docs snippets, got ${verified}`);
});

test('website: every Landing.jsx example runs with its documented output', () => {
  const landing = read('src/pages/Landing.jsx');
  const fibCode = landing.match(/const FIB = (`(?:\\.|[^`\\])*`);/);
  const fibOut = landing.match(/code={FIB} output="([^"]*)"/);
  assert.ok(fibCode && fibOut, 'hero FIB snippet and output found');
  assert.equal(runSnippet(evalLiteral(fibCode[1])).join('\n'), fibOut[1], 'hero fib output mismatch');
  let verified = 1;
  const exRe = /file: "([^"]+)",\s*code: (`(?:\\.|[^`\\])*`),\s*output: ("(?:\\.|[^"\\])*")/g;
  let m;
  while ((m = exRe.exec(landing)) !== null) {
    assert.equal(runSnippet(evalLiteral(m[2])).join('\n'), evalLiteral(m[3]), `${m[1]}: output mismatch`);
    verified++;
  }
  assert.ok(verified >= 6, `expected >=6 verified landing snippets, got ${verified}`);
});

