import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const canonicalize = value => Array.isArray(value) ? value.map(canonicalize) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])])) : value;
const digest = value => crypto.createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex');
export const transactionFile = (dataDirectory, projectId) => path.join(dataDirectory, 'requirements-transactions', `${projectId}.json`);
const LEGACY_SCHEMA = 'EC-ARCHAITECT-REQUIREMENTS-TRANSACTION-V1';
const CONFIRMATION_SCHEMA = 'EC-ARCHAITECT-REQUIREMENTS-CONFIRMATION-TRANSACTION-V1';
const INITIATIVE_SCHEMA = 'EC-ARCHAITECT-REQUIREMENTS-INITIATIVE-TRANSACTION-V1';

function transactionDigest(value) {
  return digest(Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'integrityDigest')));
}

export async function atomicRecordWrite(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const pending = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const handle = await fs.open(pending, 'wx', 0o600);
  try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8'); await handle.sync(); }
  finally { await handle.close(); }
  await fs.rename(pending, file);
  const directory = await fs.open(path.dirname(file), 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

export async function readCommittedTransaction(dataDirectory, projectId) {
  const transaction = await readRequirementsTransaction(dataDirectory, projectId);
  if (!transaction) return null;
  if ([CONFIRMATION_SCHEMA, INITIATIVE_SCHEMA].includes(transaction.schema) && transaction.phase !== 'COMMITTED') {
    const error = new Error('REQUIREMENTS_RECOVERY_REQUIRED'); error.code = 'REQUIREMENTS_RECOVERY_REQUIRED'; throw error;
  }
  return transaction;
}

export async function readRequirementsTransaction(dataDirectory, projectId) {
  try {
    const transaction = JSON.parse(await fs.readFile(transactionFile(dataDirectory, projectId), 'utf8'));
    const legacy = transaction.schema === LEGACY_SCHEMA;
    const confirmation = transaction.schema === CONFIRMATION_SCHEMA;
    const initiative = transaction.schema === INITIATIVE_SCHEMA;
    const linked = transaction.nextDiscovery?.sessions?.find(item => item.sessionId ===
      (confirmation ? transaction.confirmation?.discoverySessionId : initiative ? transaction.deferral?.coreDiscoverySessionId : (transaction.sessionId ?? transaction.nextRequirements?.lastGovernedRevision?.sessionId)));
    const commonValid = (legacy || confirmation || initiative) && transaction.projectId === projectId &&
      transaction.nextRequirements?.projectId === projectId && transaction.nextDiscovery?.projectId === projectId &&
      Boolean(linked) && linked.requirementsRevision === transaction.nextRequirements.revision &&
      linked.requirementsDigest === transaction.nextRequirements.integrityDigest &&
      transaction.integrityDigest === transactionDigest(transaction);
    const confirmationValid = !confirmation ||
      ['PREPARED', 'COMMITTED'].includes(transaction.phase) &&
      typeof transaction.requestId === 'string' && transaction.requestId.length <= 128 &&
      typeof transaction.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(transaction.fingerprint) &&
      transaction.confirmation?.confirmationId && transaction.confirmation.confirmationId === transaction.nextRequirements.lastGovernedConfirmation?.confirmationId &&
      transaction.confirmation.confirmedRequirementsRevision === transaction.nextRequirements.revision &&
      transaction.confirmation.confirmedRequirementsDigest === transaction.nextRequirements.integrityDigest &&
      transaction.confirmation.confirmedDiscoveryRevision === transaction.nextDiscovery.revision &&
      transaction.confirmation.confirmedDiscoveryDigest === transaction.nextDiscovery.integrityDigest &&
      linked.confirmationId === transaction.confirmation.confirmationId &&
      transaction.previousRequirementsDigest && transaction.previousDiscoveryDigest &&
      (transaction.phase === 'PREPARED' ? transaction.event == null :
        transaction.event && typeof transaction.event.eventId === 'string' && Number.isSafeInteger(transaction.event.sequence) &&
        typeof transaction.event.eventHash === 'string' && /^[a-f0-9]{64}$/.test(transaction.event.eventHash));
    const initiativeValid = !initiative ||
      ['PREPARED', 'COMMITTED'].includes(transaction.phase) &&
      typeof transaction.requestId === 'string' && transaction.requestId.length <= 128 &&
      /^[a-f0-9]{64}$/.test(transaction.fingerprint) &&
      transaction.deferral?.schema === 'EC-ARCHAITECT-GITHUB-OWNER-REQUIREMENTS-DEFERRAL-V1' &&
      transaction.deferral?.requestId === transaction.requestId &&
      transaction.nextRequirements?.lastInitiativeTransition?.requestId === transaction.requestId &&
      transaction.deferral?.coreRequirementsRevision === transaction.nextRequirements.revision &&
      transaction.deferral?.coreRequirementsDigest === transaction.nextRequirements.integrityDigest &&
      transaction.deferral?.coreDiscoveryRevision === transaction.nextDiscovery.revision &&
      transaction.deferral?.coreDiscoveryDigest === transaction.nextDiscovery.integrityDigest &&
      linked?.status === 'REQUIREMENTS_REVIEW' &&
      transaction.previousRequirementsDigest && transaction.previousDiscoveryDigest &&
      (transaction.phase === 'PREPARED' ? transaction.event == null :
        transaction.event && typeof transaction.event.eventId === 'string' && Number.isSafeInteger(transaction.event.sequence) &&
        typeof transaction.event.eventHash === 'string' && /^[a-f0-9]{64}$/.test(transaction.event.eventHash));
    if (!commonValid || !confirmationValid || !initiativeValid) throw new Error('REQUIREMENTS_TRANSACTION_INVALID');
    return transaction;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) throw new Error('REQUIREMENTS_TRANSACTION_INVALID');
    throw error;
  }
}

async function prepareGovernedTransaction(dataDirectory, projectId, schema, body) {
  const file = transactionFile(dataDirectory, projectId);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const transaction = { schema, projectId, phase: 'PREPARED', ...body, event: null };
  transaction.integrityDigest = transactionDigest(transaction);
  const pending = `${file}.prepare-${process.pid}-${crypto.randomUUID()}`;
  const handle = await fs.open(pending, 'wx', 0o600);
  try { await handle.writeFile(`${JSON.stringify(transaction, null, 2)}\n`, 'utf8'); await handle.sync(); }
  finally { await handle.close(); }
  try {
    // link() publishes the complete prepared record atomically and refuses to
    // replace an earlier transaction marker.
    await fs.link(pending, file);
    await fs.rm(pending);
    const directory = await fs.open(path.dirname(file), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  } catch (error) {
    await fs.rm(pending, { force: true }).catch(() => {});
    if (error.code === 'EEXIST') { const conflict = new Error('REQUIREMENTS_RECOVERY_REQUIRED'); conflict.code = 'REQUIREMENTS_RECOVERY_REQUIRED'; throw conflict; }
    throw error;
  }
  return transaction;
}

export const prepareConfirmationTransaction = (dataDirectory, projectId, body) =>
  prepareGovernedTransaction(dataDirectory, projectId, CONFIRMATION_SCHEMA, body);
export const prepareInitiativeTransaction = (dataDirectory, projectId, body) =>
  prepareGovernedTransaction(dataDirectory, projectId, INITIATIVE_SCHEMA, body);

async function commitGovernedTransaction(dataDirectory, projectId, transaction, event, schema) {
  if (transaction?.schema !== schema || transaction.phase !== 'PREPARED' ||
      typeof event?.eventId !== 'string' || !Number.isSafeInteger(event.sequence) ||
      typeof event.eventHash !== 'string' || !/^[a-f0-9]{64}$/.test(event.eventHash)) {
    throw new Error('REQUIREMENTS_TRANSACTION_INVALID');
  }
  const committed = { ...transaction, phase: 'COMMITTED', event: {
    eventId: event.eventId, sequence: event.sequence, eventHash: event.eventHash,
  } };
  delete committed.integrityDigest;
  committed.integrityDigest = transactionDigest(committed);
  await atomicRecordWrite(transactionFile(dataDirectory, projectId), committed);
  return committed;
}

export const commitConfirmationTransaction = (dataDirectory, projectId, transaction, event) =>
  commitGovernedTransaction(dataDirectory, projectId, transaction, event, CONFIRMATION_SCHEMA);
export const commitInitiativeTransaction = (dataDirectory, projectId, transaction, event) =>
  commitGovernedTransaction(dataDirectory, projectId, transaction, event, INITIATIVE_SCHEMA);

export async function commitTransaction(dataDirectory, projectId, body, beforePublish = () => {}) {
  const file = transactionFile(dataDirectory, projectId);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const transaction = { schema: 'EC-ARCHAITECT-REQUIREMENTS-TRANSACTION-V1', projectId, ...body };
  transaction.integrityDigest = digest(transaction);
  const pending = `${file}.pending-${process.pid}-${crypto.randomUUID()}`;
  const handle = await fs.open(pending, 'wx', 0o600);
  try { await handle.writeFile(`${JSON.stringify(transaction, null, 2)}\n`, 'utf8'); await handle.sync(); }
  finally { await handle.close(); }
  try {
    // A committed transaction is the logical publication point. Both readers use
    // its snapshots until the two legacy files have been synchronized.
    beforePublish();
    await fs.rename(pending, file);
    const directory = await fs.open(path.dirname(file), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  } catch (error) { await fs.rm(pending, { force: true }); throw error; }
  return transaction;
}

export async function clearCommittedTransaction(dataDirectory, projectId) {
  const file = transactionFile(dataDirectory, projectId);
  await fs.rm(file);
  const directory = await fs.open(path.dirname(file), 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}
