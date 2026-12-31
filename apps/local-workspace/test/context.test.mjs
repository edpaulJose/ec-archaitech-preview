import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { collectAssistantSourceContext, redactSensitiveText, scanRepository } from '../src/scanner.mjs';

async function contextFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-context-test-'));
  const files = {
    'package.json': '{"dependencies":{"next":"1.0.0"}}',
    'src/api/auth.ts': "import { validateSession } from '../services/auth';\nexport const handler = validateSession;\n",
    'src/services/auth.ts': "import { sessionSchema } from '../types/session';\nexport function validateSession(value: unknown) { return sessionSchema.parse(value); }\n",
    'src/types/session.ts': 'export const sessionSchema = { parse(value: unknown) { return value; } };\n',
    'src/services/unrelated.ts': 'export const unrelated = true;\n',
    'src/market/cache.ts': 'export const cache = new Map();\n',
    'tests/auth.test.ts': "import { handler } from '../src/api/auth';\ntest('auth', () => handler);\n",
    'README.md': '# Context fixture\n',
    '.env': 'SECRET=must-not-read\n',
  };
  for (const [relative, content] of Object.entries(files)) { const target = path.join(root, relative); await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, content); }
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('targeted selection prioritizes question terms, import relationships, tests, and config', async t => {
  const root = await contextFixture(t), scan = await scanRepository(root);
  const context = await collectAssistantSourceContext(root, scan, { question: 'Investigate authentication session validation and related API tests', maxFiles: 8, maxTotalBytes: 20_000, maxFileBytes: 4_000 });
  const selected = context.files.map(file => file.path);
  assert(selected.includes('package.json'));
  assert(selected.includes('src/api/auth.ts'));
  assert(selected.includes('src/services/auth.ts'));
  assert(selected.includes('src/types/session.ts'));
  assert(context.relationships.some(edge => edge.from === 'src/api/auth.ts' && edge.to === 'src/services/auth.ts' && edge.kind === 'source-import'));
  assert(context.relationships.some(edge => edge.from === 'src/services/auth.ts' && edge.to === 'src/types/session.ts' && edge.kind === 'source-import'));
  assert.equal(context.selection.filesSelected, context.files.length);
  assert(context.selection.candidatesConsidered >= context.files.length);
  assert(context.selection.omittedRelevant.every(file => !selected.includes(file)));
});

test('targeted context remains bounded, redacted, and isolated from another root', async t => {
  const root = await contextFixture(t), outside = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-archaitech-context-outside-'));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.writeFile(path.join(outside, 'outside.ts'), 'OUTSIDE_SENTINEL');
  const scan = await scanRepository(root);
  const context = await collectAssistantSourceContext(root, scan, { question: 'authentication', maxFiles: 2, maxTotalBytes: 100, maxFileBytes: 60 });
  assert(context.files.length <= 2);
  assert(context.files.every(file => Buffer.byteLength(file.content) <= 60));
  assert(context.files.reduce((total, file) => total + Buffer.byteLength(file.content), 0) <= 100);
  assert(!JSON.stringify(context).includes('OUTSIDE_SENTINEL'));
  assert(!JSON.stringify(context).includes('must-not-read'));
  assert.equal(redactSensitiveText('token=sk-test-token-value-123456789'), 'token=[REDACTED TOKEN]');
});

test('question terms split compound technology and path words deterministically', async t => {
  const root = await contextFixture(t), scan = await scanRepository(root);
  const context = await collectAssistantSourceContext(root, scan, { question: 'market-data cache', maxFiles: 4 });
  assert(context.selection.questionTerms.includes('market'));
  assert(context.selection.questionTerms.includes('data'));
  assert(context.selection.questionTerms.includes('cache'));
  assert(context.files.some(file => file.path === 'src/market/cache.ts'));
});
