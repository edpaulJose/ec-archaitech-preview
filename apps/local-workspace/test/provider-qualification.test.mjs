import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { ProviderQualificationStore } from '../src/provider-qualification.mjs';

test('provider qualification is project-bound, durable and execution-disabled', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-provider-qualification-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const identity = await createProjectIdentity({ id: 'provider-project', repositoryPath: root }); const store = new ProviderQualificationStore(root, identity);
  const record = await store.qualify({ providerId: 'fixture', capabilities: { readOnlyInspection: true }, permissionState: { readOnlyInspection: 'available' }, health: 'healthy', authentication: 'authenticated', evidence: ['fixture:qualification'] }, { expectedRevision: 0 });
  assert.equal(record.status, 'qualified'); assert.equal(record.executionAuthorization, 'not-granted');
  const recovered = await new ProviderQualificationStore(root, identity).read(); assert.equal(recovered.records[0].providerId, 'fixture');
  await assert.rejects(() => new ProviderQualificationStore(root, { ...identity, identityDigest: 'f'.repeat(64) }).read(), /PROVIDER_QUALIFICATION_PROJECT_MISMATCH/);
});

test('provider qualification fails closed for unavailable, expired and tampered records', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-provider-qualification-negative-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const identity = await createProjectIdentity({ id: 'provider-project', repositoryPath: root }); const store = new ProviderQualificationStore(root, identity);
  const unavailable = await store.qualify({ providerId: 'fixture', health: 'unavailable', authentication: 'unavailable' }, { expectedRevision: 0 }); assert.equal(unavailable.status, 'unavailable');
  const expired = await store.qualify({ providerId: 'fixture', health: 'healthy', authentication: 'authenticated', expiresAt: '2000-01-01T00:00:00.000Z' }, { expectedRevision: 1 }); assert.equal(expired.status, 'expired');
  const file = path.join(root, 'provider-qualifications', `${identity.projectId}.json`); const persisted = JSON.parse(await fs.readFile(file, 'utf8')); persisted.records[0].status = 'qualified'; await fs.writeFile(file, JSON.stringify(persisted)); await assert.rejects(() => store.read(), /PROVIDER_QUALIFICATION_INTEGRITY_INVALID/);
});

test('malformed provider expiry cannot be interpreted as perpetual qualification', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-provider-qualification-expiry-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const identity = await createProjectIdentity({ id: 'test-project', repositoryPath: root });
  const store = new ProviderQualificationStore(root, identity);
  await assert.rejects(store.qualify({ providerId: 'fixture', health: 'healthy',
    authentication: 'authenticated', expiresAt: 'invalid' }), /EXPIRY_INVALID/);
  assert.equal((await store.read()).revision, 0);
});
