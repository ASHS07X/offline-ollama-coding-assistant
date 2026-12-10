const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {
  ConversationStore,
  excerptAround,
  normalizeRelativePath,
  parseConversationData,
  parseModelChanges,
  proposalBaseIsCurrent,
  requestOllama,
  requestOllamaTags,
  toOllamaMessages,
} = require('../out/core.js');
const MarkdownIt = require('../media/markdown-it.min.js');
const { createRenderer } = require('../media/renderer.js');

class MemoryStorage {
  value;
  backup;
  writes = 0;
  async read() { return this.value; }
  async write(value) { this.value = value; this.writes += 1; }
  async preserveCorrupt(value) { this.backup = value; }
}

async function withServer(handler, callback) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  try {
    await callback(port, server);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function jsonLine(value) {
  return JSON.stringify(value) + '\n';
}

test('Ollama request posts only the local chat payload and handles split stream chunks', async () => {
  const seen = { url: '', body: '' };
  await withServer((request, response) => {
    seen.url = request.url;
    request.setEncoding('utf8');
    request.on('data', (chunk) => seen.body += chunk);
    request.on('end', () => {
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      const frame = jsonLine({ message: { content: 'offline' }, done: false }) + jsonLine({ message: { content: ' works' }, done: true });
      response.write(frame.slice(0, 13));
      response.write(frame.slice(13, 43));
      response.end(frame.slice(43));
    });
  }, async (port) => {
    const chunks = [];
    await requestOllama('qwen2.5-coder:7b', 4096, [{ role: 'user', content: 'hello' }], (chunk) => chunks.push(chunk), port).promise;
    assert.equal(seen.url, '/api/chat');
    assert.deepEqual(chunks, ['offline', ' works']);
    const body = JSON.parse(seen.body);
    assert.equal(body.model, 'qwen2.5-coder:7b');
    assert.equal(body.stream, true);
    assert.equal(body.options.num_ctx, 4096);
  });
});

test('Ollama stream rejects malformed, incomplete, HTTP error, and missing-model responses', async (t) => {
  await t.test('malformed NDJSON', async () => withServer((_request, response) => response.end('{bad json}\n'), async (port) => {
    await assert.rejects(requestOllama('qwen2.5-coder:7b', 4096, [], () => {}, port).promise, /invalid local stream response/i);
  }));
  await t.test('stream without done marker', async () => withServer((_request, response) => response.end(jsonLine({ message: { content: 'partial' }, done: false })), async (port) => {
    await assert.rejects(requestOllama('qwen2.5-coder:7b', 4096, [], () => {}, port).promise, /ended the local stream/i);
  }));
  await t.test('HTTP and model error', async () => withServer((_request, response) => {
    response.writeHead(404, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: 'model not found' }));
  }, async (port) => {
    await assert.rejects(requestOllama('local-test-model', 4096, [], () => {}, port).promise, /ollama pull local-test-model/i);
  }));
});

test('Ollama request can be cancelled while the local server is streaming', async () => {
  await withServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    response.write(jsonLine({ message: { content: 'partial' }, done: false }));
  }, async (port) => {
    const request = requestOllama('qwen2.5-coder:7b', 4096, [], () => {}, port);
    setTimeout(request.cancel, 30);
    await assert.rejects(request.promise, /request cancelled/i);
  });
});

test('local model diagnostic reads model tags and reports names', async () => {
  await withServer((_request, response) => response.end(JSON.stringify({ models: [{ name: 'qwen2.5-coder:7b' }, { name: 'tiny:latest' }] })), async (port) => {
    assert.deepEqual(await requestOllamaTags(port), ['qwen2.5-coder:7b', 'tiny:latest']);
  });
});

test('legacy chat history migrates without losing context', () => {
  const legacy = [{
    id: 'old', title: 'Old chat', createdAt: 1, updatedAt: 2,
    messages: [{ role: 'user', content: 'Explain', timestamp: 2, context: { fileName: 'a.ts', languageId: 'typescript', text: 'const x=1', wasTruncated: false, selectionLabel: 'open file' } }],
  }];
  const parsed = parseConversationData(legacy);
  assert.equal(parsed.legacy, true);
  assert.equal(parsed.conversations[0].saveState, 'saved');
  assert.equal(parsed.conversations[0].messages[0].contexts[0].text, 'const x=1');
});

test('session-only chats stay in memory until Save, then future turns persist', async () => {
  const storage = new MemoryStorage();
  const store = new ConversationStore(storage);
  await store.load();
  const conversation = await store.create('pending');
  await store.appendMessage({ role: 'user', content: 'hello', timestamp: 1 }, conversation.id);
  assert.equal(storage.writes, 0);
  store.markSavePromptAsked(conversation.id);
  assert.equal(conversation.saveState, 'session');
  await store.save(conversation.id);
  assert.equal(JSON.parse(storage.value).version, 2);
  await store.appendMessage({ role: 'assistant', content: 'hi', timestamp: 2 }, conversation.id);
  assert.equal(storage.writes, 2);
  assert.equal(JSON.parse(storage.value).conversations[0].messages.length, 2);
});

test('versioned history loads, reopens, deletes, and clears saved chats', async () => {
  const storage = new MemoryStorage();
  const store = new ConversationStore(storage);
  await store.load();
  const saved = await store.create('saved');
  await store.appendMessage({ role: 'user', content: 'persist', timestamp: 1 }, saved.id);
  const reopened = new ConversationStore(storage);
  await reopened.load();
  assert.equal(reopened.getActive().id, saved.id);
  await reopened.delete(saved.id);
  assert.equal(reopened.getAll().length, 0);
  await reopened.clearAll();
  assert.deepEqual(JSON.parse(storage.value).conversations, []);
});

test('unreadable history is preserved for recovery', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const storage = new MemoryStorage();
  storage.value = '{bad';
  const store = new ConversationStore(storage);
  await store.load();
  assert.equal(storage.backup, '{bad');
  assert.match(store.loadNotice, /recovery copy/i);
  assert.equal(store.getAll().length, 0);
});

test('multi-file response accepts up to five relative replacement paths only', () => {
  const changes = parseModelChanges(JSON.stringify({ changes: [
    { path: 'src/a.ts', content: 'a' },
    { path: 'src/b.ts', content: 'b' },
  ] }));
  assert.equal(changes[1].path, 'src/b.ts');
  assert.throws(() => parseModelChanges(JSON.stringify({ changes: [{ path: '../outside.ts', content: '' }] })), /escape/i);
  assert.throws(() => parseModelChanges(JSON.stringify({ changes: [{ path: 'C:/outside.ts', content: '' }] })), /relative/i);
  assert.throws(() => parseModelChanges(JSON.stringify({ changes: [{ path: 'a.ts', content: '' }, { path: 'a.ts', content: 'duplicate' }] })), /more than once/i);
  assert.throws(() => parseModelChanges(JSON.stringify({ changes: Array.from({ length: 6 }, (_, i) => ({ path: i + '.ts', content: '' })) })), /1–5/i);
});

test('file proposals are rejected when editor contents changed after preview', () => {
  assert.equal(proposalBaseIsCurrent('const value = 1;', 'const value = 1;'), true);
  assert.equal(proposalBaseIsCurrent('const value = 2;', 'const value = 1;'), false);
  assert.equal(proposalBaseIsCurrent('new file contents', undefined), false);
});

test('path normalization and context excerpts stay within their intended limits', () => {
  assert.equal(normalizeRelativePath('src\\feature.ts'), 'src/feature.ts');
  assert.throws(() => normalizeRelativePath('/outside.ts'), /relative/i);
  assert.throws(() => normalizeRelativePath('a/../../outside.ts'), /escape/i);
  const source = Array.from({ length: 200 }, (_, index) => 'line ' + index).join('\n');
  const excerpt = excerptAround(source, source.indexOf('line 100'), 180);
  assert.equal(excerpt.wasTruncated, true);
  assert.match(excerpt.text, /line 100/);
  assert.ok(excerpt.text.length <= 190);
});

test('message builder keeps recent turns and marks multi-file requests as structured JSON', () => {
  const messages = toOllamaMessages([
    { role: 'user', content: 'old question ' + 'x'.repeat(6000), timestamp: 1 },
    { role: 'assistant', content: 'old answer', timestamp: 2 },
    { role: 'user', content: 'new question', mode: 'multiEdit', timestamp: 3, contexts: [{ fileName: 'src/a.ts', relativePath: 'src/a.ts', workspaceFolder: 'demo', languageId: 'typescript', text: 'const a = 1;', wasTruncated: false, selectionLabel: 'open file' }] },
  ], 'You are local.', 1024);
  assert.ok(messages.at(-1).content.includes('"changes"'));
  assert.ok(messages.at(-1).content.includes('src/a.ts'));
  assert.ok(!messages.some((message) => message.content.startsWith('old question')));
});

test('Markdown output escapes HTML and never creates remote links or images', () => {
  const markdown = createRenderer(MarkdownIt);
  const html = markdown.render('<script>alert(1)</script>\n\n[remote](https://example.com) ![photo](https://example.com/image.png)\n\n```js\nconst answer = "<script>";\n```');
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('<span class="markdown-link">remote</span>'));
  assert.ok(html.includes('photo'));
  assert.ok(html.includes('token-keyword'));
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('href='));
  assert.ok(!html.includes('src='));
});
