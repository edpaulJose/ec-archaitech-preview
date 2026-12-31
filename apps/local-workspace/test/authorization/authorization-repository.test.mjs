import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { AuthorizationRepository } from '../../src/authorization/authorization-repository.mjs';

const host = { kind: 'host', installationId: 'fixture-installation' };
const project = {
  ...host, kind: 'project', projectId: 'project-a', repositoryRoot: '/fixture/project-a',
  repositoryIdentity: 'fixture:project-a', projectIdentityDigest: 'a'.repeat(64),
};
const other = { ...project, projectId: 'project-b', projectIdentityDigest: 'b'.repeat(64) };
const policy = {
  'fixture-enroll': {
    kind: 'host', terminal: false,
    transition({ state, event }) {
      assert.equal(state, null);
      assert.deepEqual(event.payload, { actor: 'fixture' });
      return { enrolled: 'fixture' };
    },
  },
  'fixture-approve': {
    kind: 'project', terminal: false,
    transition({ state, event }) {
      assert.equal(state, null);
      assert.deepEqual(event.payload, { actor: 'fixture' });
      return { status: 'approved' };
    },
  },
  'fixture-revoke': {
    kind: 'project', terminal: true,
    transition({ state, event }) {
      assert.equal(state?.status, 'approved');
      assert.deepEqual(event.payload, { actor: 'fixture' });
      return { status: 'revoked' };
    },
  },
};

const command = (expectedSequence = 0, requestId = 'approval-1', type = 'fixture-approve') =>
  ({ requestId, expectedSequence, type, payload: { actor: 'fixture' } });
const repo = (dataDirectory, options = {}) => new AuthorizationRepository({
  dataDirectory, operations: policy, ...options,
});
const permittedFixture = () => true;
const aggDir = root => path.join(root, 'authorization', 'project-' + project.projectId);
const ledger = root => path.join(aggDir(root), 'aggregate.json');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-sa01-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repository = repo(root);
  await repository.initialize(host, permittedFixture);
  await repository.initialize(project, permittedFixture);
  return { root, repository };
}

const ownAppend = (repository, entry) => repository.transact(project, () => entry);

function child(t, root, id, hold) {
  const worker = fork(fileURLToPath(import.meta.url), ['worker', root, id, hold ?? 'none'], {
    execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  t.after(() => { if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL'); });
  return worker;
}

async function workerMain() {
  const [, , , root, id, hold] = process.argv;
  const repository = repo(root, {
    async checkpoint(stage) {
      if (stage !== hold) return;
      process.send({ stage, pid: process.pid });
      await once(process, 'message');
    },
  });
  try {
    if (hold === 'contend') {
      try {
        await ownAppend(repo(root, { waitMs: 0 }), command(0, id));
        process.send({ stage: 'contention', pid: process.pid, code: 'UNEXPECTED_COMMIT' });
      } catch (error) {
        process.send({ stage: 'contention', pid: process.pid, code: error.code });
      }
      await once(process, 'message');
    }
    const result = await ownAppend(repository, command(0, id));
    process.send({ ok: true, pid: process.pid, sequence: result.view.sequence });
  } catch (error) {
    process.send({ ok: false, pid: process.pid, code: error.code });
  } finally {
    process.disconnect();
  }
}

if (process.argv[2] === 'worker') {
  await workerMain();
} else {
  test('explicit commissioning, host context, immutable snapshots and restart replay', async t => {
    const { root, repository } = await fixture(t);
    await assert.rejects(repository.initialize(other, () => false), { code: 'AUTHORIZATION_INITIALIZATION_DENIED' });
    await assert.rejects(repository.initialize(project, permittedFixture), { code: 'AUTHORIZATION_ALREADY_INITIALIZED' });
    await repository.transact(host, () => command(0, 'enroll', 'fixture-enroll'));
    await repository.transact(project, ({ current, host: observedHost }) => {
      assert.equal(current.sequence, 0);
      assert.equal(observedHost.state.enrolled, 'fixture');
      return command();
    });
    await ownAppend(repository, command(1, 'revocation-1', 'fixture-revoke'));
    const { view } = await repo(root).transact(project);
    assert.deepEqual(view.state, { status: 'revoked' });
    assert.equal(view.events[1].priorHash, view.events[0].eventHash);
    assert.throws(() => { view.events[0].command.payload.actor = 'other'; }, TypeError);
    assert.equal(view.sequence, 2);
    assert.equal((await fs.stat(ledger(root))).mode & 0o777, 0o600);
    t.diagnostic('sequence=' + view.sequence + ' head=' + view.head);
  });

  test('duplicate request returns its historical receipt, mutated request and stale writers reject', async t => {
    const { root, repository } = await fixture(t);
    const approved = await ownAppend(repository, command());
    await ownAppend(repository, command(1, 'revocation-1', 'fixture-revoke'));
    const before = await fs.readFile(ledger(root));
    const retry = await ownAppend(repo(root), command());
    assert.equal(retry.duplicate, true);
    assert.equal(retry.event.eventId, approved.event.eventId);
    assert.equal(retry.view.state.status, 'revoked');
    await assert.rejects(ownAppend(repository, command(0, 'approval-1', 'fixture-revoke')),
      { code: 'AUTHORIZATION_REQUEST_CONFLICT' });
    await assert.rejects(ownAppend(repository, command(0, 'other-request')), { code: 'AUTHORIZATION_SEQUENCE_CONFLICT' });
    assert.deepEqual(await fs.readFile(ledger(root)), before);
  });

  test('unknown event types, malformed values and illegal transitions leave storage unchanged', async t => {
    const { root, repository } = await fixture(t);
    const before = await fs.readFile(ledger(root));
    await assert.rejects(ownAppend(repository, command(0, 'unknown', 'unknown')), { code: 'AUTHORIZATION_EVENT_TYPE_INVALID' });
    await assert.rejects(ownAppend(repository, command(0, 'revoke', 'fixture-revoke')));
    await assert.rejects(ownAppend(repository, { ...command(), extra: true }), { code: 'AUTHORIZATION_COMMAND_INVALID' });
    await assert.rejects(ownAppend(repository, { ...command(), payload: { invalid: undefined } }),
      { code: 'AUTHORIZATION_JSON_INVALID' });
    assert.deepEqual(await fs.readFile(ledger(root)), before);
  });

  test('cross-project substitution and changed root/repository cannot open an aggregate', async t => {
    const { root, repository } = await fixture(t);
    await ownAppend(repository, command());
    await repository.initialize(other, permittedFixture);
    const file = path.join(root, 'authorization', 'project-project-b', 'aggregate.json');
    await fs.copyFile(ledger(root), file);
    await assert.rejects(repository.transact(other), { code: 'AUTHORIZATION_STATE_INDETERMINATE' });
    for (const changed of [{ repositoryRoot: '/elsewhere' }, { repositoryIdentity: 'another' }]) {
      await assert.rejects(repository.transact({ ...project, ...changed }), { code: 'AUTHORIZATION_STATE_INDETERMINATE' });
    }
    await fs.unlink(path.join(root, 'authorization', 'host.json.commissioned'));
    await assert.rejects(repository.transact(project), { code: 'AUTHORIZATION_STATE_INDETERMINATE' });
  });

  test('corruption, truncation and event structure changes deny after restart', async t => {
    const { root, repository } = await fixture(t);
    await ownAppend(repository, command());
    await ownAppend(repository, command(1, 'revocation', 'fixture-revoke'));
    const file = ledger(root);
    const bytes = await fs.readFile(file);
    const mutations = [
      x => { x.extra = true; },
      x => { x.events[0].extra = true; },
      x => { x.events[0].command.type = 'unknown'; },
      x => { x.events[1].eventId = x.events[0].eventId; },
      x => { x.events[1].command.requestId = x.events[0].command.requestId; },
      x => { x.events[1].sequence = 5; },
      x => { x.events.reverse(); },
      x => { x.events.pop(); },
      x => { x.events[1].command.payload.actor = 'other'; },
    ];
    for (const mutate of mutations) {
      const corrupt = JSON.parse(bytes);
      mutate(corrupt);
      // Canonical encoding and a recomputed aggregate checksum alone must
      // never conceal a malformed event or broken chain.
      const canon = value => Array.isArray(value) ? value.map(canon) : value !== null && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canon(value[key])])) : value;
      if (corrupt.events.length === 2) {
        const { integrityDigest, ...body } = corrupt;
        corrupt.integrityDigest = createHash('sha256').update(JSON.stringify(canon(body))).digest('hex');
      }
      await fs.writeFile(file, JSON.stringify(canon(corrupt)));
      await assert.rejects(repo(root).transact(project), { code: 'AUTHORIZATION_STATE_INDETERMINATE' }, String(mutate));
    }
    await fs.writeFile(file, bytes.subarray(0, bytes.length - 1));
    await assert.rejects(repo(root).transact(project), { code: 'AUTHORIZATION_STATE_INDETERMINATE' });
    await fs.unlink(file);
    await assert.rejects(repo(root).transact(project), { code: 'AUTHORIZATION_STATE_MISSING' });
    await assert.rejects(repo(root).initialize(project, permittedFixture), { code: 'AUTHORIZATION_STATE_INDETERMINATE' });
  });

  test('separate conflicting writers serialize and exactly one commits', { timeout: 10_000 }, async t => {
    const { root, repository } = await fixture(t);
    const first = child(t, root, 'process-1', 'before-rename');
    const [holding] = await once(first, 'message');
    assert.equal(holding.stage, 'before-rename');
    const second = child(t, root, 'process-2', 'contend');
    const [contention] = await once(second, 'message');
    assert.equal(contention.code, 'AUTHORIZATION_BUSY');
    const firstResult = once(first, 'message');
    first.send('release');
    const [winner] = await firstResult;
    const secondResult = once(second, 'message');
    second.send('retry');
    const [loser] = await secondResult;
    assert.equal(winner.ok, true);
    assert.equal(loser.code, 'AUTHORIZATION_SEQUENCE_CONFLICT');
    assert.notEqual(winner.pid, loser.pid);
    assert.equal((await repository.transact(project)).view.sequence, 1);
    t.diagnostic(JSON.stringify({ contention, winner, loser }));
  });

  test('publication faults preserve prior bytes or recover exact committed request', async t => {
    const { root } = await fixture(t);
    const before = await fs.readFile(ledger(root));
    for (const failAt of ['before-create', 'before-write', 'before-file-sync', 'before-rename']) {
      const faulty = repo(root, { checkpoint(stage) {
        if (stage === failAt) throw new Error('injected publication fault');
      } });
      await assert.rejects(ownAppend(faulty, command()), /injected publication fault/);
      assert.deepEqual(await fs.readFile(ledger(root)), before);
    }
    const faulty = repo(root, { checkpoint(stage) {
      if (stage === 'after-rename') throw new Error('injected directory sync fault');
    } });
    await assert.rejects(ownAppend(faulty, command()), { code: 'AUTHORIZATION_INDETERMINATE' });
    assert.equal((await ownAppend(repo(root), command())).duplicate, true);
    assert.equal((await repo(root).transact(project)).view.sequence, 1);
    t.diagnostic('before=' + createHash('sha256').update(before).digest('hex') +
      ' after=' + createHash('sha256').update(await fs.readFile(ledger(root))).digest('hex'));
  });

  test('replacement lock blocks old owner publication and release', async t => {
    const { root } = await fixture(t);
    const before = await fs.readFile(ledger(root));
    const lock = path.join(aggDir(root), 'transaction.lock');
    const replacement = Buffer.from('fixture replacement owner');
    const faulty = repo(root, { async checkpoint(stage) {
      if (stage !== 'before-rename') return;
      await fs.rename(lock, lock + '.fixture-former-owner');
      await fs.writeFile(lock, replacement, { flag: 'wx', mode: 0o600 });
    } });
    await assert.rejects(ownAppend(faulty, command()), { code: 'AUTHORIZATION_LOCK_LOST' });
    assert.deepEqual(await fs.readFile(lock), replacement);
    assert.deepEqual(await fs.readFile(ledger(root)), before);
  });

  for (const [stage, committed] of [['before-rename', false], ['after-rename', true], ['after-directory-sync', true]]) {
    test('killed writer at ' + stage + ' blocks admission and preserves complete state', { timeout: 10_000 }, async t => {
      const { root } = await fixture(t);
      const worker = child(t, root, 'interrupted', stage);
      const [held] = await once(worker, 'message');
      assert.equal(held.stage, stage);
      assert.equal(held.pid, worker.pid);
      const exited = once(worker, 'exit');
      assert.equal(worker.kill('SIGKILL'), true);
      assert.deepEqual(await exited, [null, 'SIGKILL']);
      const restarted = repo(root, { waitMs: 0 });
      await assert.rejects(restarted.transact(project), { code: 'AUTHORIZATION_BUSY' });
      // Simulate completed offline quiescence in this private fixture only.
      // The process above is confirmed dead and there are no other writers.
      for (const dir of [aggDir(root), path.join(root, 'authorization')]) {
        await fs.rename(path.join(dir, 'transaction.lock'), path.join(dir, 'fixture-dead-owner'));
      }
      assert.equal((await restarted.transact(project)).view.sequence, Number(committed));
      const receipt = await ownAppend(restarted, command(0, 'interrupted'));
      assert.equal(receipt.duplicate, committed);
      assert.equal(receipt.view.sequence, 1);
      t.diagnostic(JSON.stringify({ stage, killedPid: held.pid, committed, restartedSequence: receipt.view.sequence }));
    });
  }
}
