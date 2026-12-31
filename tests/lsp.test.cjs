const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');

class LspClient {
  constructor(proc) {
    this.proc = proc;
    this.buffer = '';
    this.pending = new Map();
    this.notifications = [];
    proc.stdout.on('data', (d) => this.feed(d));
  }
  feed(chunk) {
    this.buffer += chunk.toString('utf8');
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) break;
      const header = this.buffer.slice(0, headerEnd);
      const m = /Content-Length: (\d+)/.exec(header);
      if (!m) break;
      const len = Number(m[1]);
      const bodyStart = headerEnd + 4;
      if (this.buffer.length < bodyStart + len) break;
      const body = this.buffer.slice(bodyStart, bodyStart + len);
      this.buffer = this.buffer.slice(bodyStart + len);
      const msg = JSON.parse(body);
      if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
        this.pending.get(msg.id)(msg);
        this.pending.delete(msg.id);
      } else {
        this.notifications.push(msg);
      }
    }
  }
  send(obj) { this.proc.stdin.write(`Content-Length: ${Buffer.byteLength(JSON.stringify(obj))}\r\n\r\n${JSON.stringify(obj)}`); }
  request(id, method, params) {
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }
  notify(method, params) { this.send({ jsonrpc: '2.0', method, params }); }
  async waitForNotification(method, uri, timeoutMs = 8000) {
    const start = Date.now();
    for (;;) {
      const idx = this.notifications.findIndex(
        (n) => n.method === method && (!uri || n.params?.uri === uri),
      );
      if (idx !== -1) return this.notifications.splice(idx, 1)[0];
      if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${method} (${uri})`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
}

test('lsp: initialize advertises hover/documentSymbol; diagnostics, hover, symbols and clean shutdown work', async () => {
  const proc = spawn(process.execPath, [CLI, 'lsp'], { cwd: ROOT });
  const client = new LspClient(proc);
  const exited = new Promise((resolve) => proc.on('exit', (code) => resolve(code)));
  try {
    const init = await client.request(1, 'initialize', { processId: null, rootUri: null, capabilities: {} });
    assert.equal(init.error, undefined, JSON.stringify(init.error));
    assert.equal(init.result.capabilities.hoverProvider, true);
    assert.equal(init.result.capabilities.documentSymbolProvider, true);
    assert.equal(init.result.capabilities.textDocumentSync, 1);
    assert.equal(init.result.serverInfo.name, 'krypton-language-server');

    client.notify('initialized', {});

    const badUri = 'file:///tmp/krypton-lsp-bad.kr';
    client.notify('textDocument/didOpen', {
      textDocument: {
        uri: badUri,
        languageId: 'krypton',
        version: 1,
        text: 'fn double(n: i64) -> i64 { return n * 2; }\nlet x: i64 = "s";\n',
      },
    });
    const badDiag = await client.waitForNotification('textDocument/publishDiagnostics', badUri);
    const errors = badDiag.params.diagnostics.filter((d) => d.severity === 1);
    assert.ok(errors.length >= 1, 'expected at least one error diagnostic');
    const d0 = errors[0];
    assert.equal(d0.severity, 1);
    assert.match(d0.code, /KRY\d{4}/);
    assert.ok(typeof d0.message === 'string' && d0.message.length > 0);
    assert.equal(typeof d0.range.start.line, 'number');

    const goodUri = 'file:///tmp/krypton-lsp-good.kr';
    const goodText = 'struct Point { x: i64, y: i64 }\nfn double(n: i64) -> i64 { return n * 2; }\nsay double(21);\n';
    client.notify('textDocument/didOpen', {
      textDocument: { uri: goodUri, languageId: 'krypton', version: 1, text: goodText },
    });
    const goodDiag = await client.waitForNotification('textDocument/publishDiagnostics', goodUri);
    assert.deepEqual(goodDiag.params.diagnostics, []);

    // Hover over the `double` call site (line 2, 'say double(21);').
    const hover = await client.request(2, 'textDocument/hover', {
      textDocument: { uri: goodUri },
      position: { line: 2, character: 5 },
    });
    assert.ok(hover.result, `expected hover result, got ${JSON.stringify(hover)}`);
    assert.match(hover.result.contents.value, /double/);
    assert.match(hover.result.contents.value, /i64/);

    const symbols = await client.request(3, 'textDocument/documentSymbol', {
      textDocument: { uri: goodUri },
    });
    assert.ok(Array.isArray(symbols.result), 'expected a symbol array');
    const names = symbols.result.map((s) => s.name);
    assert.ok(names.includes('double'), `expected double in ${names}`);
    assert.ok(names.includes('Point'), `expected Point in ${names}`);

    // Fixing the bad document clears its diagnostics.
    client.notify('textDocument/didChange', {
      textDocument: { uri: badUri, version: 2 },
      contentChanges: [{ text: 'let x: i64 = 1;\nsay x;\n' }],
    });
    const fixed = await client.waitForNotification('textDocument/publishDiagnostics', badUri);
    assert.deepEqual(fixed.params.diagnostics, []);

    const shutdown = await client.request(4, 'shutdown', null);
    assert.equal(shutdown.result, null);
    client.notify('exit', undefined);
    const code = await Promise.race([
      exited,
      new Promise((_, reject) => setTimeout(() => reject(new Error('server did not exit')), 5000)),
    ]);
    assert.equal(code, 0);
  } finally {
    if (!proc.killed) proc.kill();
  }
});

test('lsp: exit without shutdown exits non-zero; unknown request method gets -32601', async () => {
  const proc = spawn(process.execPath, [CLI, 'lsp'], { cwd: ROOT });
  const client = new LspClient(proc);
  const exited = new Promise((resolve) => proc.on('exit', (code) => resolve(code)));
  try {
    const weird = await client.request(99, 'workspace/symbol', { query: '' });
    assert.equal(weird.error.code, -32601);
    client.notify('exit', undefined);
    const code = await Promise.race([
      exited,
      new Promise((_, reject) => setTimeout(() => reject(new Error('server did not exit')), 5000)),
    ]);
    assert.equal(code, 1);
  } finally {
    if (!proc.killed) proc.kill();
  }
});
