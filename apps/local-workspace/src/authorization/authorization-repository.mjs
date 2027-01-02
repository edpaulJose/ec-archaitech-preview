import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const SCHEMA = 'EC-ARCHAITECT-AUTHORIZATION-AGGREGATE-V1';
const LOCK_SCHEMA = 'EC-ARCHAITECT-AUTHORIZATION-LOCK-V1';
const MAX_BYTES = 16 * 1024 * 1024;
const GRANT_LIMIT = MAX_BYTES - 256 * 1024;
const MAX_DEPTH = 64;
const DIGEST = /^[a-f0-9]{64}$/;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

export class AuthorizationRepositoryError extends Error {
  constructor(code, cause) {
    super(code, { cause });
    this.code = code;
  }
}

function requireCondition(condition, code) {
  if (!condition) throw new AuthorizationRepositoryError(code);
}

function plain(value) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function exact(value, fields, code) {
  requireCondition(plain(value) && Reflect.ownKeys(value).length === fields.length &&
    fields.every(field => Object.hasOwn(value, field)), code);
}

// An explicit encoder keeps numeric-looking keys in lexicographic order too.
function canonical(value, depth = 0) {
  requireCondition(depth <= MAX_DEPTH, 'AUTHORIZATION_JSON_INVALID');
  if (value === null || typeof value === 'boolean' || typeof value === 'string' ||
    (Number.isSafeInteger(value) && !Object.is(value, -0))) return JSON.stringify(value);
  if (Array.isArray(value)) {
    requireCondition(Object.keys(value).length === value.length &&
      Reflect.ownKeys(value).length === value.length + 1, 'AUTHORIZATION_JSON_INVALID');
    const items = [];
    for (let i = 0; i < value.length; i += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
      requireCondition(descriptor && Object.hasOwn(descriptor, 'value'), 'AUTHORIZATION_JSON_INVALID');
      items.push(canonical(descriptor.value, depth + 1));
    }
    return '[' + items.join(',') + ']';
  }
  requireCondition(plain(value), 'AUTHORIZATION_JSON_INVALID');
  const keys = Object.keys(value).sort();
  requireCondition(keys.length === Reflect.ownKeys(value).length, 'AUTHORIZATION_JSON_INVALID');
  return '{' + keys.map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    requireCondition(Object.hasOwn(descriptor, 'value'), 'AUTHORIZATION_JSON_INVALID');
    return JSON.stringify(key) + ':' + canonical(descriptor.value, depth + 1);
  }).join(',') + '}';
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = value => sha256(canonical(value));
export { digest as authorizationDigest };

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

const snapshotJson = value => deepFreeze(JSON.parse(canonical(value)));

function checkBinding(input) {
  const binding = snapshotJson(input);
  const fields = ['kind', 'installationId'];
  if (binding?.kind === 'project') {
    fields.push('projectId', 'repositoryRoot', 'repositoryIdentity', 'projectIdentityDigest');
  }
  exact(binding, fields, 'AUTHORIZATION_BINDING_INVALID');
  requireCondition((binding.kind === 'host' || binding.kind === 'project') &&
    typeof binding.installationId === 'string' && ID.test(binding.installationId), 'AUTHORIZATION_BINDING_INVALID');
  if (binding.kind === 'project') {
    requireCondition(typeof binding.projectId === 'string' && ID.test(binding.projectId) &&
      typeof binding.repositoryRoot === 'string' && path.isAbsolute(binding.repositoryRoot) &&
      path.normalize(binding.repositoryRoot) === binding.repositoryRoot && !binding.repositoryRoot.includes('\0') &&
      typeof binding.repositoryIdentity === 'string' && binding.repositoryIdentity.trim().length > 0 &&
      typeof binding.projectIdentityDigest === 'string' && DIGEST.test(binding.projectIdentityDigest),
    'AUTHORIZATION_BINDING_INVALID');
  }
  return binding;
}

function checkCommand(input) {
  const command = snapshotJson(input);
  exact(command, ['requestId', 'expectedSequence', 'type', 'payload'], 'AUTHORIZATION_COMMAND_INVALID');
  requireCondition(typeof command.requestId === 'string' && ID.test(command.requestId) &&
    Number.isSafeInteger(command.expectedSequence) && command.expectedSequence >= 0 &&
    typeof command.type === 'string' && ID.test(command.type) && plain(command.payload),
  'AUTHORIZATION_COMMAND_INVALID');
  return command;
}

function ownFile(stat) {
  return stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0 && stat.nlink === 1;
}

async function readPrivate(file, limit = MAX_BYTES) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    requireCondition(ownFile(stat) && stat.size <= limit, 'AUTHORIZATION_STORAGE_INVALID');
    const bytes = await handle.readFile();
    requireCondition(bytes.length === stat.size, 'AUTHORIZATION_STORAGE_INVALID');
    return { bytes, stat };
  } finally {
    await handle.close();
  }
}

async function verifyDirectory(directory, privateDirectory = true) {
  const stat = await fs.lstat(directory);
  requireCondition(stat.isDirectory() && stat.uid === process.getuid() &&
    (stat.mode & (privateDirectory ? 0o077 : 0o022)) === 0, 'AUTHORIZATION_STORAGE_INVALID');
}

async function syncDirectory(directory) {
  const handle = await fs.open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function checkMaintenance(directory) {
  try {
    await fs.lstat(path.join(directory, 'maintenance.lock'));
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw new AuthorizationRepositoryError('AUTHORIZATION_MAINTENANCE');
}

async function acquire(directory, waitMs) {
  const file = path.join(directory, 'transaction.lock');
  const deadline = performance.now() + waitMs;
  const bytes = Buffer.from(canonical({ schema: LOCK_SCHEMA, pid: process.pid, token: randomUUID() }));
  let handle;
  for (;;) {
    await checkMaintenance(directory);
    try {
      handle = await fs.open(file, 'wx', 0o600);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      requireCondition(performance.now() < deadline, 'AUTHORIZATION_BUSY');
      await delay(Math.min(20, Math.max(1, deadline - performance.now())));
    }
  }

  // A partially recorded owner remains blocking and requires offline reconciliation.
  let stat;
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    stat = await handle.stat();
    await syncDirectory(directory);
  } finally {
    await handle.close();
  }

  async function assertOwner() {
    try {
      const observed = await readPrivate(file, 4096);
      requireCondition(observed.stat.dev === stat.dev && observed.stat.ino === stat.ino &&
        bytes.equals(observed.bytes), 'AUTHORIZATION_LOCK_LOST');
    } catch (error) {
      throw new AuthorizationRepositoryError('AUTHORIZATION_LOCK_LOST', error);
    }
  }

  return {
    async check() {
      await checkMaintenance(directory);
      await assertOwner();
    },
    async release() {
      // Under the offline recovery contract, compliant participants never replace a live lock.
      await assertOwner();
      await fs.unlink(file);
      await syncDirectory(directory);
    },
  };
}

function buildAggregate(binding, events) {
  const body = { schema: SCHEMA, binding, events };
  return { ...body, integrityDigest: digest(body) };
}

/**
 * A storage boundary for trusted service code. A closed operation catalog supplies
 * pure, deterministic transition rules and strict payload validation. This class
 * does not authenticate callers or infer authority from disk records.
 */
export class AuthorizationRepository {
  #dataDirectory;
  #rules;
  #waitMs;
  #checkpoint;

  constructor({ dataDirectory, operations, waitMs = 5000, checkpoint = null }) {
    requireCondition(typeof dataDirectory === 'string' && path.isAbsolute(dataDirectory) &&
      Number.isInteger(waitMs) && waitMs >= 0 && waitMs <= 5000 &&
      (checkpoint === null || typeof checkpoint === 'function'), 'AUTHORIZATION_CONFIGURATION_INVALID');
    requireCondition(plain(operations), 'AUTHORIZATION_CONFIGURATION_INVALID');
    this.#dataDirectory = path.resolve(dataDirectory);
    this.#waitMs = waitMs;
    this.#checkpoint = checkpoint;
    this.#rules = new Map(Object.entries(operations).map(([type, rule]) => {
      exact(rule, ['kind', 'terminal', 'transition', ...(rule.replayOnly === true ? ['replayOnly'] : [])], 'AUTHORIZATION_CONFIGURATION_INVALID');
      requireCondition(ID.test(type) && ['host', 'project'].includes(rule.kind) &&
        typeof rule.transition === 'function' && typeof rule.terminal === 'boolean',
      'AUTHORIZATION_CONFIGURATION_INVALID');
      return [type, Object.freeze({ ...rule })];
    }));
  }

  async #withLocks(binding, action) {
    const root = await fs.realpath(this.#dataDirectory);
    await verifyDirectory(root, false);
    const directory = path.join(root, 'authorization');
    await fs.mkdir(directory, { mode: 0o700 }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    await verifyDirectory(directory);
    await syncDirectory(root);

    // The host lock also serializes layout changes and global key revocation.
    const locks = [await acquire(directory, this.#waitMs)];
    const check = async () => {
      for (const lock of locks) await lock.check();
    };
    let failure;
    try {
      await check();
      const host = { kind: 'host', installationId: binding.installationId };
      const hostStateFile = path.join(directory, 'host.json');
      if (binding.kind === 'host') return await action(hostStateFile, check, null);
      const hostSnapshot = await this.#read(hostStateFile, host);
      const projectDir = path.join(directory, 'project-' + binding.projectId);
      await fs.mkdir(projectDir, { mode: 0o700 }).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
      await verifyDirectory(projectDir);
      await syncDirectory(directory);
      locks.push(await acquire(projectDir, this.#waitMs));
      await check();
      return await action(path.join(projectDir, 'aggregate.json'), check, hostSnapshot);
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      const releaseErrors = [];
      for (const lock of locks.reverse()) {
        try { await lock.release(); } catch (error) { releaseErrors.push(error); }
      }
      if (releaseErrors.length && !failure) {
        throw new AuthorizationRepositoryError('AUTHORIZATION_INDETERMINATE', new AggregateError(releaseErrors));
      }
    }
  }

  #transition(binding, state, event) {
    const rule = this.#rules.get(event.type);
    requireCondition(rule?.kind === binding.kind, 'AUTHORIZATION_EVENT_TYPE_INVALID');
    const next = rule.transition({ binding: snapshotJson(binding), state, event: snapshotJson(event) });
    requireCondition(plain(next), 'AUTHORIZATION_TRANSITION_INVALID');
    return snapshotJson(next);
  }

  #replay(aggregate, binding, bytes) {
    exact(aggregate, ['schema', 'binding', 'events', 'integrityDigest'], 'AUTHORIZATION_AGGREGATE_INVALID');
    const { schema, events, integrityDigest } = aggregate;
    requireCondition(schema === SCHEMA && Array.isArray(events) &&
      canonical(aggregate.binding) === canonical(binding), 'AUTHORIZATION_AGGREGATE_INVALID');
    requireCondition(integrityDigest === digest({ schema, binding, events }), 'AUTHORIZATION_AGGREGATE_INVALID');
    const eventIds = new Map();
    const requests = new Map();
    let priorHash = null;
    let state = null;
    let recordedAt = '';
    for (const [index, event] of events.entries()) {
      exact(event, ['eventId', 'sequence', 'priorHash', 'recordedAt', 'command', 'requestDigest', 'eventHash'],
        'AUTHORIZATION_EVENT_INVALID');
      const { eventHash, ...body } = event;
      const command = checkCommand(event.command);
      requireCondition(event.sequence === index + 1 && command.expectedSequence === index &&
        event.priorHash === priorHash && typeof event.eventId === 'string' && ID.test(event.eventId) &&
        !eventIds.has(event.eventId) && !requests.has(command.requestId) &&
        typeof event.recordedAt === 'string' && new Date(event.recordedAt).toISOString() === event.recordedAt &&
        event.recordedAt >= recordedAt &&
        event.requestDigest === digest(command) && eventHash === digest(body), 'AUTHORIZATION_EVENT_INVALID');
      state = this.#transition(binding, state, {
        ...event.command, sequence: event.sequence, recordedAt: event.recordedAt,
        ...(this.#rules.get(command.type)?.replayOnly ? {
          priorHash: event.priorHash, eventId: event.eventId,
          approvalCommand: eventIds.get(command.payload.record?.review?.approvalEventId) ?? null,
        } : {}),
      });
      eventIds.set(event.eventId, command);
      requests.set(command.requestId, event);
      priorHash = eventHash;
      recordedAt = event.recordedAt;
    }
    return { aggregate, requests, view: deepFreeze({
      binding, sequence: events.length, head: priorHash, state, events, maintenanceRequired: bytes >= GRANT_LIMIT,
    }) };
  }

  async #load(file, binding) {
    try {
      const marker = await readPrivate(file + '.commissioned', 64).catch(error => {
        throw new AuthorizationRepositoryError('AUTHORIZATION_STATE_INDETERMINATE', error);
      });
      requireCondition(marker.bytes.toString('utf8') === digest(binding), 'AUTHORIZATION_STATE_INDETERMINATE');
      const { bytes } = await readPrivate(file);
      const aggregate = JSON.parse(bytes.toString('utf8'));
      requireCondition(bytes.equals(Buffer.from(canonical(aggregate))), 'AUTHORIZATION_AGGREGATE_INVALID');
      return this.#replay(aggregate, binding, bytes.length);
    } catch (error) {
      if (error.code === 'ENOENT') throw new AuthorizationRepositoryError('AUTHORIZATION_STATE_MISSING', error);
      throw new AuthorizationRepositoryError('AUTHORIZATION_STATE_INDETERMINATE', error);
    }
  }

  async #read(file, binding) {
    return (await this.#load(file, binding)).view;
  }

  async #publish(file, bytes, check, beforePublish = null) {
    const temp = file + '.pending-' + randomUUID();
    let renamed = false;
    try {
      await this.#checkpoint?.('before-create', { file, temp });
      const handle = await fs.open(temp, 'wx', 0o600);
      try {
        await this.#checkpoint?.('before-write', { file, temp });
        await handle.writeFile(bytes);
        await this.#checkpoint?.('before-file-sync', { file, temp });
        await handle.sync();
      } finally {
        await handle.close();
      }
      await this.#checkpoint?.('before-rename', { file, temp });
      await check();
      // Admission checks must run at the final publication boundary, after
      // all asynchronous preparation and before the committed rename.
      beforePublish?.();
      await fs.rename(temp, file);
      renamed = true;
      await this.#checkpoint?.('after-rename', { file, temp });
      await syncDirectory(path.dirname(file));
      await this.#checkpoint?.('after-directory-sync', { file, temp });
      await check();
      const observed = await readPrivate(file);
      requireCondition(bytes.equals(observed.bytes), 'AUTHORIZATION_PUBLICATION_MISMATCH');
    } catch (error) {
      if (renamed) throw new AuthorizationRepositoryError('AUTHORIZATION_INDETERMINATE', error);
      throw error;
    }
  }

  /**
   * Explicit commissioning only. Existence of the marker blocks reinitialization
   * even after removal of committed state. The caller must verify commissioning
   * authority independently under the trusted host policy.
   */
  async initialize(bindingInput, verifyCommissioning) {
    const binding = checkBinding(bindingInput);
    requireCondition(typeof verifyCommissioning === 'function', 'AUTHORIZATION_INITIALIZATION_DENIED');
    return this.#withLocks(binding, async (file, check, host) => {
      requireCondition(await verifyCommissioning({ binding, host }) === true, 'AUTHORIZATION_INITIALIZATION_DENIED');
      try {
        await fs.lstat(file);
        throw new AuthorizationRepositoryError('AUTHORIZATION_ALREADY_INITIALIZED');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      const marker = file + '.commissioned';
      await check();
      const handle = await fs.open(marker, 'wx', 0o600).catch(error => {
        if (error.code === 'EEXIST') throw new AuthorizationRepositoryError('AUTHORIZATION_STATE_INDETERMINATE', error);
        throw error;
      });
      try {
        await handle.writeFile(digest(binding));
        await handle.sync();
      } finally {
        await handle.close();
      }
      await syncDirectory(path.dirname(file));
      const aggregate = buildAggregate(binding, []);
      await this.#publish(file, Buffer.from(canonical(aggregate)), check);
      return this.#read(file, binding);
    });
  }

  /**
   * Observe validated state under serialization and optionally commit one command.
   * A null decision performs a read only. Retry receipts are historical results.
   */
  async transact(bindingInput, decide = () => null, { beforePublish = null } = {}) {
    const binding = checkBinding(bindingInput);
    requireCondition(beforePublish === null || typeof beforePublish === 'function', 'AUTHORIZATION_PUBLICATION_GUARD_INVALID');
    return this.#withLocks(binding, async (file, check, host) => {
      const current = await this.#load(file, binding);
      const input = await decide({ current: current.view, host });
      await check();
      if (input === null) return { view: current.view, event: null, duplicate: false };
      const command = checkCommand(input);
      // The local aggregate is not a protected head. Even a duplicate must
      // never be returned as a successful protected publication here.
      requireCondition(!this.#rules.get(command.type)?.replayOnly, 'AUTHORIZATION_PROTECTED_LEDGER_REQUIRED');
      const requestDigest = digest(command);
      const existing = current.requests.get(command.requestId);
      if (existing) {
        requireCondition(existing.requestDigest === requestDigest, 'AUTHORIZATION_REQUEST_CONFLICT');
        return { view: current.view, event: existing, duplicate: true };
      }
      requireCondition(command.expectedSequence === current.view.sequence, 'AUTHORIZATION_SEQUENCE_CONFLICT');
      const body = {
        eventId: randomUUID(),
        sequence: current.view.sequence + 1,
        priorHash: current.view.head,
        recordedAt: new Date().toISOString(),
        command,
        requestDigest,
      };
      const event = { ...body, eventHash: digest(body) };
      const aggregate = buildAggregate(binding, [...current.view.events, event]);
      const bytes = Buffer.from(canonical(aggregate));
      const terminal = this.#rules.get(command.type)?.terminal === true;
      requireCondition(bytes.length < (terminal ? MAX_BYTES : GRANT_LIMIT), 'AUTHORIZATION_CAPACITY_EXCEEDED');
      const next = this.#replay(aggregate, binding, bytes.length);
      await this.#publish(file, bytes, check, beforePublish);
      return { view: next.view, event, duplicate: false };
    });
  }
}
