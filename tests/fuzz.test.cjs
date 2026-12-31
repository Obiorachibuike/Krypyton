const test = require('node:test');
const assert = require('node:assert/strict');
const kr = require('../dist/index.js');

// Deterministic PRNG so failures are reproducible.
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FRAGMENTS = [
  'let', 'const', 'say', 'fn', 'if', 'else', 'while', 'return', 'true', 'false',
  'x', 'abc', '42', '3.14', '"str"', '"unterminated', '=', '+', '-', '*', '/', '%',
  '(', ')', '{', '}', ':', ';', ',', '==', '!=', '<=', '&&', '||', '->', '+=',
  '# comment\n', '// c\n', '\\', '"', '!', '<', '>', 'e', '1e', '@', '\x00', 'é',
];

test('fuzz smoke: random garbage never crashes the lexer/parser with a non-Krypton error', () => {
  const rand = mulberry32(20261231);
  for (let iter = 0; iter < 500; iter++) {
    const len = 1 + Math.floor(rand() * 40);
    let src = '';
    for (let i = 0; i < len; i++) src += FRAGMENTS[Math.floor(rand() * FRAGMENTS.length)] + ' ';
    try {
      const tokens = kr.tokenize(src);
      new kr.Parser(tokens).parse();
    } catch (e) {
      assert.ok(
        e instanceof kr.KryptonError,
        `iteration ${iter}: non-Krypton error for ${JSON.stringify(src)}: ${e && e.stack}`,
      );
      assert.match(e.message, /^KRY\d+ at \d+:\d+: /);
    }
  }
});

test('deeply nested expressions fail with a diagnostic instead of a stack overflow', () => {
  const src = 'say ' + '('.repeat(5000) + '1' + ')'.repeat(5000) + ';';
  assert.throws(
    () => new kr.Parser(kr.tokenize(src)).parse(),
    (e) => e instanceof kr.KryptonError && /nested too deeply/.test(e.message),
  );
});

test('deeply nested unary operators fail with a diagnostic instead of a stack overflow', () => {
  const src = 'say ' + '-'.repeat(5000) + '1;';
  assert.throws(
    () => new kr.Parser(kr.tokenize(src)).parse(),
    (e) => e instanceof kr.KryptonError && /nested too deeply/.test(e.message),
  );
});

test('lexer rejects invalid characters and escapes with stable codes', () => {
  assert.throws(() => kr.tokenize('let x = @;'), /KRY1001/);
  assert.throws(() => kr.tokenize('say "abc'), /KRY1002/);
  assert.throws(() => kr.tokenize('say "\\q"'), /KRY1003/);
  assert.throws(() => kr.tokenize('say "a" | "b"'), /KRY1001.*\|\|/);
});
