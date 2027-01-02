import { authorizationDigest } from './authorization-repository.mjs';
import { inspectProtectedReceipt } from '../protected-verification.mjs';
import { validateRequirementRecord } from '../requirements-registry.mjs';
import { validateArchitectureDecision } from '../architecture-decisions.mjs';
import { validatePlan } from '../engineering-plan-approval.mjs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { evidenceFilesystemTestRoot, publishEvidenceFile, readEvidenceFile, WORK_PACKAGE_EVIDENCE_CAPABILITY } from './evidence-filesystem.mjs';

export class EvidenceResolutionError extends Error { constructor(code) { super(code); this.code = code; } }

export const WORK_PACKAGE_EVIDENCE_SCHEMA = 'EC-ARCHAITECT-WORK-PACKAGE-QUALIFICATION-EVIDENCE-V1';
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const canonicalJson = value => Array.isArray(value) ? `[${value.map(canonicalJson).join(',')}]` : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}` : JSON.stringify(value);
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function exactObject(value, fields) { return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field)); }
function schema(value) {
  if (!exactObject(value, ['schema','evidenceId','project','plan','workPackage','qualification','verification','publishedAt']) || value.schema !== WORK_PACKAGE_EVIDENCE_SCHEMA || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.evidenceId)) throw new EvidenceResolutionError('EVIDENCE_SCHEMA_INVALID');
  if (!exactObject(value.project,['projectId','repositoryIdentity','canonicalRepositoryRoot','projectIdentityDigest']) || !exactObject(value.plan,['planId','planRevision','planDigest','scopeDigest','exclusionsDigest']) || !exactObject(value.workPackage,['workPackageId','definitionDigest','acceptanceCriteriaDigest']) || !exactObject(value.qualification,['disposition','criteriaResults']) || !exactObject(value.verification,['sourceFiles','testFiles','registrySnapshotSha256','commands','environment','startedAt','completedAt','results','sanitizedOutputDigests','independentVerificationProcedure'])) throw new EvidenceResolutionError('EVIDENCE_SCHEMA_INVALID');
  if (!Number.isSafeInteger(value.plan.planRevision) || value.plan.planRevision < 1 || ![value.project.projectIdentityDigest,value.plan.planDigest,value.plan.scopeDigest,value.plan.exclusionsDigest,value.workPackage.definitionDigest,value.workPackage.acceptanceCriteriaDigest,value.verification.registrySnapshotSha256].every(isDigest)) throw new EvidenceResolutionError('EVIDENCE_SCHEMA_INVALID');
  const nonEmpty = item => typeof item === 'string' && item.trim().length > 0;
  const timestamp = item => nonEmpty(item) && Number.isFinite(Date.parse(item)) && new Date(item).toISOString() === item;
  const files = items => Array.isArray(items) && items.every(item => exactObject(item,['path','sha256']) && nonEmpty(item.path) && isDigest(item.sha256));
  if (!['projectId','repositoryIdentity','canonicalRepositoryRoot'].every(key => nonEmpty(value.project[key])) || !['planId'].every(key => nonEmpty(value.plan[key])) || !['workPackageId'].every(key => nonEmpty(value.workPackage[key]))) throw new EvidenceResolutionError('EVIDENCE_SCHEMA_INVALID');
  if (!nonEmpty(value.qualification.disposition) || !Array.isArray(value.qualification.criteriaResults) || !value.qualification.criteriaResults.length || value.qualification.criteriaResults.some(item => !exactObject(item,['criterionId','result','evidenceReferences']) || !nonEmpty(item.criterionId) || item.result !== 'PASS' || !Array.isArray(item.evidenceReferences) || !item.evidenceReferences.length || !item.evidenceReferences.every(nonEmpty)) || new Set(value.qualification.criteriaResults.map(item=>item.criterionId)).size!==value.qualification.criteriaResults.length) throw new EvidenceResolutionError('EVIDENCE_SCHEMA_INVALID');
  const v=value.verification, resultKeys=['exitCode','passed','failed','skipped'];
  if (!files(v.sourceFiles) || !v.sourceFiles.length || !files(v.testFiles) || !v.testFiles.length || !Array.isArray(v.commands) || !v.commands.length || !v.commands.every(nonEmpty) || !exactObject(v.environment,['node','pnpm','platform','workingDirectory']) || !Object.values(v.environment).every(nonEmpty) || !timestamp(v.startedAt) || !timestamp(v.completedAt) || Date.parse(v.completedAt)<Date.parse(v.startedAt) || !exactObject(v.results,resultKeys) || !Number.isSafeInteger(v.results.exitCode) || v.results.exitCode!==0 || !Number.isSafeInteger(v.results.passed) || v.results.passed<1 || !Number.isSafeInteger(v.results.failed) || v.results.failed!==0 || !Number.isSafeInteger(v.results.skipped) || v.results.skipped<0 || !Array.isArray(v.sanitizedOutputDigests) || !v.sanitizedOutputDigests.every(isDigest) || !nonEmpty(v.independentVerificationProcedure) || !timestamp(value.publishedAt) || Date.parse(value.publishedAt)<Date.parse(v.completedAt)) throw new EvidenceResolutionError('EVIDENCE_SCHEMA_INVALID');
  return value;
}
function expectedBinding(expected) {
  const required = ['projectId','projectIdentityDigest','repositoryIdentity','canonicalRepositoryRoot','planId','planRevision','planDigest','scopeDigest','exclusionsDigest','workPackageId','definitionDigest','acceptanceCriteriaDigest'];
  if (!exactObject(expected, required)) throw new EvidenceResolutionError('EVIDENCE_EXPECTED_BINDING_INVALID');
  if (![expected.projectId,expected.repositoryIdentity,expected.canonicalRepositoryRoot,expected.planId,expected.workPackageId].every(value=>typeof value==='string'&&value.trim()) || !Number.isSafeInteger(expected.planRevision) || expected.planRevision<1 || ![expected.projectIdentityDigest,expected.planDigest,expected.scopeDigest,expected.exclusionsDigest,expected.definitionDigest,expected.acceptanceCriteriaDigest].every(isDigest)) throw new EvidenceResolutionError('EVIDENCE_EXPECTED_BINDING_INVALID');
}
function assertBinding(evidence, expected) {
  expectedBinding(expected); schema(evidence);
  const actual = { projectId:evidence.project.projectId, projectIdentityDigest:evidence.project.projectIdentityDigest, repositoryIdentity:evidence.project.repositoryIdentity, canonicalRepositoryRoot:evidence.project.canonicalRepositoryRoot, planId:evidence.plan.planId, planRevision:evidence.plan.planRevision, planDigest:evidence.plan.planDigest, scopeDigest:evidence.plan.scopeDigest, exclusionsDigest:evidence.plan.exclusionsDigest, workPackageId:evidence.workPackage.workPackageId, definitionDigest:evidence.workPackage.definitionDigest, acceptanceCriteriaDigest:evidence.workPackage.acceptanceCriteriaDigest };
  if (canonicalJson(actual) !== canonicalJson(expected)) throw new EvidenceResolutionError('EVIDENCE_BINDING_MISMATCH');
}
async function privateRoot() {
  const testRoot = evidenceFilesystemTestRoot();
  if (testRoot) return path.resolve(testRoot);
  const configured = path.resolve(os.homedir(), '.ec-archaitech', 'data');
  const temporaryRoots=[os.tmpdir(),'/tmp','/private/tmp','/var/folders','/private/var/folders'].map(root=>path.resolve(root));
  if (temporaryRoots.some(root=>configured===root||configured.startsWith(`${root}${path.sep}`))) throw new EvidenceResolutionError('EVIDENCE_ROOT_INVALID');
  return configured;
}
function evidencePath(root, expected, relativePath) {
  if (typeof relativePath !== 'string' || path.isAbsolute(relativePath) || relativePath.includes('\\') || relativePath.split('/').some(part => !part || part === '.' || part === '..')) throw new EvidenceResolutionError('EVIDENCE_PATH_INVALID');
  if (![expected.projectId,expected.planId,expected.workPackageId].every(value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value))) throw new EvidenceResolutionError('EVIDENCE_EXPECTED_BINDING_INVALID');
  const expectedPrefix = path.join('qualification-evidence', expected.projectId, expected.planId, `r${expected.planRevision}`, expected.workPackageId);
  if (!relativePath.startsWith(`${expectedPrefix}/`)) throw new EvidenceResolutionError('EVIDENCE_PATH_INVALID');
  const target = path.resolve(root, relativePath);
  if (!target.startsWith(`${path.join(root, expectedPrefix)}${path.sep}`)) throw new EvidenceResolutionError('EVIDENCE_PATH_INVALID');
  return target;
}
function validateOperationOptions(input, allowed) { if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!allowed.includes(key))) throw new EvidenceResolutionError('EVIDENCE_REQUEST_INVALID'); }
export async function publishWorkPackageEvidence(input) {
  validateOperationOptions(input,['relativePath','evidence','expected']);
  const {relativePath,evidence,expected}=input;
  const root=await privateRoot(); assertBinding(evidence,expected); evidencePath(root,expected,relativePath);
  if (!evidenceFilesystemTestRoot()) throw new EvidenceResolutionError(WORK_PACKAGE_EVIDENCE_CAPABILITY.code);
  const bytes=Buffer.from(canonicalJson(evidence),'utf8');
  try {
    await publishEvidenceFile(relativePath,bytes);
    const observed=await readEvidenceFile(relativePath);
    if(!observed.equals(bytes)) throw new EvidenceResolutionError('EVIDENCE_PUBLICATION_INDETERMINATE');
    return {relativePath,sha256:sha256(observed),byteLength:observed.length};
  } catch(error) {
    if(error instanceof EvidenceResolutionError) throw error;
    const code=error?.code;
    throw new EvidenceResolutionError(code ?? 'EVIDENCE_PUBLICATION_FAILED');
  }
}

export async function resolveWorkPackageEvidence(input) {
  validateOperationOptions(input,['relativePath','expectedSha256','expected']);
  const {relativePath,expectedSha256,expected}=input;
  const root=await privateRoot(); expectedBinding(expected); if(!isDigest(expectedSha256)) throw new EvidenceResolutionError('EVIDENCE_DIGEST_INVALID'); evidencePath(root,expected,relativePath);
  if (!evidenceFilesystemTestRoot()) throw new EvidenceResolutionError(WORK_PACKAGE_EVIDENCE_CAPABILITY.code);
  try {
    const bytes=await readEvidenceFile(relativePath);
    if(sha256(bytes)!==expectedSha256) throw new EvidenceResolutionError('EVIDENCE_INTEGRITY_FAILURE');
    const evidence=JSON.parse(bytes.toString('utf8'));
    if(!Buffer.from(canonicalJson(evidence)).equals(bytes)) throw new EvidenceResolutionError('EVIDENCE_INTEGRITY_FAILURE');
    assertBinding(evidence,expected);
    return {status:'CURRENT',evidence,sha256:expectedSha256};
  } catch(error) { if(error instanceof EvidenceResolutionError) throw error; throw new EvidenceResolutionError(error?.code ?? 'EVIDENCE_INTEGRITY_FAILURE'); }
}


function ensureCurrent(status, unavailableCode) {
  const value = String(status ?? 'UNVERIFIED').toUpperCase();
  if (value !== 'CURRENT') throw new EvidenceResolutionError(unavailableCode);
}

export function resolveRequirementEvidence(record, projectIdentity, requirementIds = []) {
  try { validateRequirementRecord(record, projectIdentity); } catch (error) { throw new EvidenceResolutionError(error.code ?? 'EVIDENCE_REQUIREMENTS_INVALID'); }
  const wanted = new Set(requirementIds.map(String));
  const requirements = record.requirements.filter(item => !wanted.size || wanted.has(item.requirementId));
  if (wanted.size && requirements.length !== wanted.size) throw new EvidenceResolutionError('EVIDENCE_REQUIREMENT_MISSING');
  for (const requirement of requirements) for (const evidence of requirement.evidence ?? []) ensureCurrent(evidence.status, 'EVIDENCE_REQUIREMENT_NOT_CURRENT');
  return Object.freeze({ kind: 'requirements', projectId: record.projectId, projectIdentityDigest: record.projectIdentityDigest, revision: record.revision, integrityDigest: record.integrityDigest, requirements });
}

export function resolveArchitectureEvidence(record, projectIdentity, decisionIds = []) {
  try { validateArchitectureDecision(record, projectIdentity); } catch (error) { throw new EvidenceResolutionError(error.code ?? 'EVIDENCE_ARCHITECTURE_INVALID'); }
  const wanted = new Set(decisionIds.map(String));
  const decisions = record.decisions.filter(item => !wanted.size || wanted.has(item.decisionId));
  if (wanted.size && decisions.length !== wanted.size) throw new EvidenceResolutionError('EVIDENCE_ARCHITECTURE_MISSING');
  for (const decision of decisions) {
    if (decision.status !== 'proposed') throw new EvidenceResolutionError('EVIDENCE_ARCHITECTURE_NOT_CURRENT');
    for (const evidence of decision.evidence ?? []) ensureCurrent(evidence.status, 'EVIDENCE_ARCHITECTURE_NOT_CURRENT');
  }
  return Object.freeze({ kind: 'architecture', projectId: record.projectId, projectIdentityDigest: record.projectIdentityDigest, revision: record.revision, integrityDigest: record.integrityDigest, decisions });
}

export function resolvePlanEvidence(plan, projectIdentity, expected = {}) {
  try { validatePlan(plan, projectIdentity); } catch (error) { throw new EvidenceResolutionError(error.code ?? 'EVIDENCE_PLAN_INVALID'); }
  if (expected.planRevision != null && plan.planRevision !== expected.planRevision) throw new EvidenceResolutionError('EVIDENCE_PLAN_REVISION_MISMATCH');
  if (expected.planDigest != null && plan.planDigest !== expected.planDigest) throw new EvidenceResolutionError('EVIDENCE_PLAN_DIGEST_MISMATCH');
  return Object.freeze({ kind: 'plan', projectId: plan.projectId, projectIdentityDigest: plan.projectIdentityDigest, planId: plan.planId, planRevision: plan.planRevision, planDigest: plan.planDigest, authorizedImplementationScope: plan.authorizedImplementationScope, explicitExclusions: plan.explicitExclusions });
}

// The host supplies custody and resolveCurrent through a private composition
// boundary. There is deliberately no default filesystem or local-trust fallback.
// Atomic commitExclusive must fence the project/operation at the current ledger
// sequence, durably retain the bytes and prohibit replacement. Never retry a
// failed write here. Resolve the expected digest in a fresh process instead.
export function taskReceiptResolver({ custody, resolveCurrent } = {}) {
  const requireCustody = () => {
    if (!custody || typeof custody.readRetained !== 'function' || typeof resolveCurrent !== 'function')
      throw new EvidenceResolutionError('PROTECTED_CUSTODY_UNAVAILABLE');
  };
  async function inspect(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length > 16 * 1024 * 1024)
      throw new EvidenceResolutionError('PROTECTED_ARTIFACT_INVALID');
    const envelope = JSON.parse(bytes.toString('utf8'));
    if (!Buffer.from(canonicalJson(envelope)).equals(bytes))
      throw new EvidenceResolutionError('PROTECTED_ARTIFACT_INVALID');
    const { binding, policy } = await resolveCurrent();
    const result = inspectProtectedReceipt(envelope, binding, policy);
    return { result, key: { projectIdentityDigest: binding.projectIdentityDigest, operationId: binding.operationId,
      sequence: policy.sequence, receiptDigest: result.receiptDigest, retainUntil: envelope.receipt.retainUntil } };
  }
  async function resolve(receiptDigest) {
    requireCustody();
    if (!isDigest(receiptDigest)) throw new EvidenceResolutionError('PROTECTED_ARTIFACT_INVALID');
    const { binding, policy } = await resolveCurrent();
    const query = { projectIdentityDigest: binding.projectIdentityDigest, operationId: binding.operationId,
      sequence: policy.sequence, receiptDigest };
    const artifact = await custody.readRetained({ ...query });
    if (!artifact || !Buffer.isBuffer(artifact.bytes) || sha256(artifact.bytes) !== receiptDigest)
      throw new EvidenceResolutionError('PROTECTED_ARTIFACT_UNAVAILABLE');
    const { result, key } = await inspect(Buffer.from(artifact.bytes));
    if (canonicalJson(key) !== canonicalJson(artifact.seal) ||
        canonicalJson(key) !== canonicalJson({ ...query, retainUntil: key.retainUntil }))
      throw new EvidenceResolutionError('PROTECTED_RETENTION_CONFLICT');
    return result;
  }
  async function publish(envelope) {
    requireCustody();
    if (typeof custody.commitExclusive !== 'function') throw new EvidenceResolutionError('PROTECTED_CUSTODY_UNAVAILABLE');
    const address = authorizationDigest(envelope);
    const bytes = Buffer.from(canonicalJson(envelope));
    if (sha256(bytes) !== address) throw new EvidenceResolutionError('PROTECTED_ARTIFACT_INVALID');
    const { key } = await inspect(bytes);
    await custody.commitExclusive({ ...key }, bytes);
    return resolve(address);
  }
  return Object.freeze({ publish, resolve });
}
