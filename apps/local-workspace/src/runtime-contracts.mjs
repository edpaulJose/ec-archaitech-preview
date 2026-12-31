import crypto from 'node:crypto';
import { createProjectIdentity, PROVENANCE } from './platform-contracts.mjs';

export const STAGE_IDS = Object.freeze([
  'requirement-interpretation', 'repository-investigation', 'evidence-analysis',
  'root-cause-analysis', 'architecture-evaluation', 'engineering-strategy',
  'task-decomposition', 'instruction-generation',
]);
export const STAGE_STATUSES = Object.freeze(['completed', 'needs-clarification', 'insufficient-context', 'blocked', 'failed']);
export const RUNTIME_SCHEMA = 'EC-ARCHAITECT-INTELLIGENCE-RUNTIME-V1';

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
export const runtimeDigest = value => crypto.createHash('sha256').update(stable(value)).digest('hex');

export function createScanIdentity({ projectIdentity, scan }) {
  if (!projectIdentity?.identityDigest || !scan || typeof scan !== 'object') throw new Error('RUNTIME_SCAN_IDENTITY_INVALID');
  const body = { schema: 'EC-ARCHAITECT-SCAN-IDENTITY-V1', projectIdentityDigest: projectIdentity.identityDigest, scannedAt: scan.scannedAt ?? null, repositoryRoot: scan.repositoryRoot ?? projectIdentity.repositoryRoot, git: scan.git ?? null, totalFilesObserved: scan.totalFilesObserved ?? null };
  return { ...body, scanDigest: runtimeDigest(body) };
}

export function createContextDigest(context = {}) { return runtimeDigest({ files: context.files ?? [], relationships: context.relationships ?? [], selection: context.selection ?? {} }); }

export function createClaim({ id, description, provenance, evidence = [], confidence = 'unknown', counterevidence = [], missingInformation = [], recommendedVerification = [] }) {
  if (!id || !description) throw new Error('RUNTIME_CLAIM_INVALID');
  if (!PROVENANCE.includes(provenance)) throw new Error('RUNTIME_CLAIM_PROVENANCE_INVALID');
  return { id: String(id), description: String(description), provenance, evidence: evidence.map(String), confidence: String(confidence), counterevidence: counterevidence.map(String), missingInformation: missingInformation.map(String), recommendedVerification: recommendedVerification.map(String) };
}

export function createStageResult({ stageId, status, projectIdentity, scanIdentity, contextDigest, claims = [], output = {}, warnings = [], missingInformation = [], execution = {} }) {
  if (!STAGE_IDS.includes(stageId)) throw new Error('RUNTIME_STAGE_ID_INVALID');
  if (!STAGE_STATUSES.includes(status)) throw new Error('RUNTIME_STAGE_STATUS_INVALID');
  const body = { schema: 'EC-ARCHAITECT-STAGE-RESULT-V1', stageId, status, projectIdentity, scanIdentity, contextDigest, claims, output, warnings: warnings.map(String), missingInformation: missingInformation.map(String), execution: { ...execution } };
  return { ...body, resultDigest: runtimeDigest({ ...body, execution: {} }) };
}

export function validateStageResult(result, binding) {
  if (!result || result.schema !== 'EC-ARCHAITECT-STAGE-RESULT-V1') throw new Error('RUNTIME_STAGE_RESULT_INVALID');
  if (!STAGE_IDS.includes(result.stageId) || !STAGE_STATUSES.includes(result.status)) throw new Error('RUNTIME_STAGE_RESULT_INVALID');
  if (result.projectIdentity?.identityDigest !== binding.projectIdentity?.identityDigest) throw new Error('RUNTIME_PROJECT_IDENTITY_MISMATCH');
  if (result.scanIdentity?.scanDigest !== binding.scanIdentity?.scanDigest) throw new Error('RUNTIME_SCAN_IDENTITY_MISMATCH');
  if (result.contextDigest !== binding.contextDigest) throw new Error('RUNTIME_CONTEXT_DIGEST_MISMATCH');
  for (const claim of result.claims ?? []) {
    if (!PROVENANCE.includes(claim.provenance)) throw new Error('RUNTIME_CLAIM_PROVENANCE_INVALID');
    if (['observed', 'inferred'].includes(claim.provenance) && (!Array.isArray(claim.evidence) || claim.evidence.length === 0)) throw new Error('RUNTIME_CLAIM_EVIDENCE_REQUIRED');
  }
  const expected = runtimeDigest({ schema: result.schema, stageId: result.stageId, status: result.status, projectIdentity: result.projectIdentity, scanIdentity: result.scanIdentity, contextDigest: result.contextDigest, claims: result.claims, output: result.output, warnings: result.warnings, missingInformation: result.missingInformation, execution: {} });
  if (result.resultDigest !== expected) throw new Error('RUNTIME_STAGE_DIGEST_MISMATCH');
  return result;
}

export function registerRuntimeStage(registry, { stageId, run, validateInput = () => true }) {
  if (!STAGE_IDS.includes(stageId) || typeof run !== 'function' || typeof validateInput !== 'function') throw new Error('RUNTIME_STAGE_REGISTRATION_INVALID');
  if (registry.has(stageId)) throw new Error('RUNTIME_STAGE_DUPLICATE');
  registry.set(stageId, { stageId, run, validateInput });
  return registry;
}

export function createRuntime({ stages = new Map(), sequence = STAGE_IDS } = {}) {
  const registry = new Map(stages);
  for (const stage of registry.values()) if (!STAGE_IDS.includes(stage.stageId) || typeof stage.run !== 'function') throw new Error('RUNTIME_STAGE_REGISTRATION_INVALID');
  const ordered = [...sequence];
  if (ordered.some(stageId => !STAGE_IDS.includes(stageId)) || new Set(ordered).size !== ordered.length) throw new Error('RUNTIME_SEQUENCE_INVALID');
  return {
    stages: registry,
    async run({ project, objective, scan, context = {}, input = {} }) {
      const projectIdentity = await createProjectIdentity(project);
      const scanIdentity = createScanIdentity({ projectIdentity, scan });
      if (scanIdentity.repositoryRoot !== projectIdentity.repositoryRoot) throw new Error('RUNTIME_PROJECT_IDENTITY_MISMATCH');
      const contextDigest = createContextDigest(context);
      const binding = { projectIdentity, scanIdentity, contextDigest };
      const request = { schema: RUNTIME_SCHEMA, projectIdentity, scanIdentity, contextDigest, objective: String(objective ?? '').trim(), scan, context, memory: Array.isArray(input.memory) ? input.memory : [], input };
      if (!request.objective) throw new Error('RUNTIME_OBJECTIVE_REQUIRED');
      const results = [];
      for (const stageId of ordered) {
        const stage = registry.get(stageId);
        if (!stage) return { ...request, status: 'blocked', blockedAt: stageId, results, warnings: [`Stage is not registered: ${stageId}`] };
        if (!stage.validateInput(request, results)) return { ...request, status: 'blocked', blockedAt: stageId, results, warnings: [`Stage input rejected: ${stageId}`] };
        let result;
        try { result = await stage.run({ request, binding, priorResults: results }); }
        catch (error) { result = createStageResult({ stageId, status: 'failed', ...binding, warnings: [error.code ?? error.message], execution: { error: error.code ?? error.message } }); }
        validateStageResult(result, { ...binding });
        results.push(result);
        if (result.status !== 'completed') return { ...request, status: result.status, blockedAt: stageId, results, warnings: result.warnings, missingInformation: result.missingInformation };
      }
      return { ...request, status: 'completed', results, warnings: [], missingInformation: [] };
    },
  };
}
