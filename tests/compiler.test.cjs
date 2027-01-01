const test = require('node:test');
const assert = require('node:assert/strict');
const cbs = require('../dist/index.js');

test('tokenizes keywords, identifiers and numbers', () => {
  const tokens = cbs.tokenize('let answer = 42');
  assert.deepEqual(tokens.slice(0, 4).map(t => t.kind), ['let', 'identifier', 'equal', 'number']);
});

test('parses and interprets declarations and arithmetic', () => {
  const program = new cbs.Parser(cbs.tokenize('let x = 6 * 7\nsay x')).parse();
  assert.deepEqual(cbs.interpret(program), ['42']);
});

test('prints string and numeric values', () => {
  const program = new cbs.Parser(cbs.tokenize('say "hello"\nsay 2 + 3')).parse();
  assert.deepEqual(cbs.interpret(program), ['hello', '5']);
});

test('rejects a type mismatch', () => {
  const program = new cbs.Parser(cbs.tokenize('let x: number = "wrong"')).parse();
  assert.throws(() => cbs.checkProgram(program), /Cannot assign string to number/);
});

test('rejects use of an undeclared variable', () => {
  const program = new cbs.Parser(cbs.tokenize('say missing')).parse();
  assert.throws(() => cbs.interpret(program), /Unknown variable 'missing'/);
});

test('emits LLVM IR with native printf calls', () => {
  const program = new cbs.Parser(cbs.tokenize('say "hello"\nsay 42')).parse();
  const ir = cbs.emitLLVM(program);
  assert.match(ir, /define i32 @main\(\)/);
  assert.match(ir, /@printf/);
  assert.match(ir, /c\"hello\\00\"/); // Stage 5: KIR string const global
});
