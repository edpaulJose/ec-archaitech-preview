import { refreshRepositoryUnderstanding } from '../../src/profile-composition.mjs';
import { scanRepository, collectAssistantSourceContext } from '../../src/scanner.mjs';
import { GuidedProjectDiscoveryStore, summarizeRepositoryInvestigation } from '../../src/guided-project-discovery.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProjectIdentity } from '../../src/platform-contracts.mjs';
import { RequirementsStore } from '../../src/requirements-registry.mjs';
import { ArchitectureDecisionStore } from '../../src/architecture-decisions.mjs';
import { EngineeringPlanStore } from '../../src/engineering-plan-approval.mjs';
import { resolveRequirementEvidence, resolveArchitectureEvidence, resolvePlanEvidence, resolveWorkPackageEvidence, publishWorkPackageEvidence, EvidenceResolutionError } from '../../src/authorization/evidence-resolver.mjs';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { configureEvidenceFilesystemForTests } from '../../src/authorization/evidence-filesystem.mjs';
import { fileURLToPath } from 'node:url';

const nativeTestBuild = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-evidence-native-test-'));
const nativeTestBinary = path.join(nativeTestBuild, 'evidence-fs-helper');
const nativeBuild = spawnSync(process.execPath, [fileURLToPath(new URL('../../native/evidence-fs/build-evidence-fs-helper.mjs', import.meta.url)), '--testing', '--output', nativeTestBinary], { cwd: path.resolve('.'), encoding: 'utf8' });
if (nativeBuild.status !== 0) throw new Error(`Native test helper build failed: ${nativeBuild.stderr}`);

test('evidence resolver validates project binding and current evidence', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ec-evidence-resolver-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const identity = await createProjectIdentity({ id: 'evidence-project', repositoryPath: root }); const store = new RequirementsStore(root, identity);
  await store.upsert({ requirementId: 'REQ-1', classification: 'functional', title: 'Bound requirement', statement: 'A requirement', acceptanceCriteria: ['It is verified'], status: 'accepted-for-planning', evidence: [{ reference: 'source:one', kind: 'source', status: 'CURRENT', projectId: identity.projectId, projectIdentityDigest: identity.identityDigest }] }, { expectedRevision: 0 });
  const record = await store.read(); const resolved = resolveRequirementEvidence(record, identity, ['REQ-1']); assert.equal(resolved.requirements[0].requirementId, 'REQ-1');
  const stale = structuredClone(record); stale.requirements[0].evidence[0].status = 'STALE'; stale.integrityDigest = record.integrityDigest;
  assert.throws(() => resolveRequirementEvidence(stale, identity), error => error instanceof EvidenceResolutionError && error.code === 'REQUIREMENTS_INTEGRITY_INVALID');
  assert.throws(() => resolveRequirementEvidence(record, { ...identity, projectId: 'foreign' }), /REQUIREMENTS_PROJECT_BINDING_MISMATCH/);
});

test('production evidence operations stay deferred even when a helper binary exists', async t => {
  const { data } = await fixtureHome(t), f = qualificationFixture(data);
  const published = await publishFixture(f); f.sha256 = published.sha256;
  await fs.access(nativeTestBinary);
  configureEvidenceFilesystemForTests(null);
  t.mock.method(os, 'homedir', () => process.env.HOME);
  await assert.rejects(publishFixture(f), failure('EVIDENCE_CAPABILITY_DEFERRED'));
  await assert.rejects(resolveFixture(f), failure('EVIDENCE_CAPABILITY_DEFERRED'));
  assert.equal((await fs.readFile(path.join(data, f.relativePath))).length > 0, true);
});

test('production native helper build is disabled while test builds remain explicit', () => {
  const buildScript = fileURLToPath(new URL('../../native/evidence-fs/build-evidence-fs-helper.mjs', import.meta.url));
  const production = spawnSync(process.execPath, [buildScript], { cwd: path.resolve('.'), encoding: 'utf8' });
  assert.notEqual(production.status, 0);
  assert.match(production.stderr, /EVIDENCE_CAPABILITY_DEFERRED/);
});

test('test-only adapter requires explicit test-context configuration', async t => {
  const original = process.env.NODE_TEST_CONTEXT;
  try {
    delete process.env.NODE_TEST_CONTEXT;
    assert.throws(() => configureEvidenceFilesystemForTests({ helperPath: nativeTestBinary,
      testRoot: '/tmp/untrusted-test-root' }), /EVIDENCE_TEST_ADAPTER_UNAVAILABLE/);
  } finally {
    if (original === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = original;
  }
});

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
function qualificationFixture(root) {
  const expected={projectId:'fixture-project',projectIdentityDigest:'a'.repeat(64),repositoryIdentity:'github:fixture/repo',canonicalRepositoryRoot:'/fixture/repo',planId:'A1-PLAN-01',planRevision:1,planDigest:'b'.repeat(64),scopeDigest:'c'.repeat(64),exclusionsDigest:'d'.repeat(64),workPackageId:'A1P-01',definitionDigest:'e'.repeat(64),acceptanceCriteriaDigest:'f'.repeat(64)};
  const evidence={schema:'EC-ARCHAITECT-WORK-PACKAGE-QUALIFICATION-EVIDENCE-V1',evidenceId:'123e4567-e89b-42d3-a456-426614174000',project:{projectId:expected.projectId,repositoryIdentity:expected.repositoryIdentity,canonicalRepositoryRoot:expected.canonicalRepositoryRoot,projectIdentityDigest:expected.projectIdentityDigest},plan:{planId:expected.planId,planRevision:1,planDigest:expected.planDigest,scopeDigest:expected.scopeDigest,exclusionsDigest:expected.exclusionsDigest},workPackage:{workPackageId:expected.workPackageId,definitionDigest:expected.definitionDigest,acceptanceCriteriaDigest:expected.acceptanceCriteriaDigest},qualification:{disposition:'EXISTING_IMPLEMENTATION_SATISFIES_A1P01',criteriaResults:[{criterionId:'A1P-01-AC-01',result:'PASS',evidenceReferences:['sha256:'+ '1'.repeat(64)]}]},verification:{sourceFiles:[{path:'src/example.mjs',sha256:'1'.repeat(64)}],testFiles:[{path:'test/example.test.mjs',sha256:'2'.repeat(64)}],registrySnapshotSha256:'3'.repeat(64),commands:['node --test'],environment:{node:'26.13.0',pnpm:'12.16.1',platform:'darwin',workingDirectory:'/fixture/repo'},startedAt:'2026-12-03T00:00:00.000Z',completedAt:'2026-12-03T00:01:00.000Z',results:{exitCode:0,passed:1,failed:0,skipped:0},sanitizedOutputDigests:['4'.repeat(64)],independentVerificationProcedure:'Recompute hashes and rerun tests.'},publishedAt:'2026-12-03T00:01:00.000Z'};
  return {root,expected,evidence,relativePath:`qualification-evidence/${expected.projectId}/${expected.planId}/r1/${expected.workPackageId}/qualification-v1.json`};
}
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : value && typeof value==='object' ? `{${Object.keys(value).sort().map(k=>`${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}` : JSON.stringify(value);
async function fixtureHome(t) {
 const parent=await fs.realpath(os.tmpdir()), home=await fs.mkdtemp(path.join(parent,'ec-evidence-disposable-'));
 t.after(()=>fs.rm(home,{recursive:true,force:true})); t.mock.method(os,'homedir',()=>home);
 const data=path.join(home,'.ec-archaitech','data'); await fs.mkdir(data,{recursive:true,mode:0o700}); await fs.chmod(path.dirname(data),0o700); await fs.chmod(data,0o700);
 configureEvidenceFilesystemForTests({helperPath:nativeTestBinary,testRoot:data}); t.after(()=>configureEvidenceFilesystemForTests(null));
 return {home,data};
}
const failure = code => error => error instanceof EvidenceResolutionError && error.code===code;
async function publishFixture(f) { return publishWorkPackageEvidence({relativePath:f.relativePath,evidence:f.evidence,expected:f.expected}); }
async function resolveFixture(f, expected=f.expected, relativePath=f.relativePath, expectedSha256=f.sha256) { return resolveWorkPackageEvidence({relativePath,expectedSha256,expected}); }

test('publishes exact canonical bytes with exclusive no-overwrite semantics', async t=>{
 const {data}=await fixtureHome(t), f=qualificationFixture(data), output=await publishFixture(f), file=path.join(data,f.relativePath), bytes=await fs.readFile(file);
 f.sha256=output.sha256; assert.equal(output.sha256,digest(bytes)); assert.equal(bytes.toString('utf8'),canonical(f.evidence)); assert.equal(output.byteLength,bytes.length);
 assert.equal((await fs.stat(file)).mode&0o777,0o600); assert.equal((await fs.stat(path.dirname(file))).mode&0o777,0o700);
 assert.equal((await resolveFixture(f)).status,'CURRENT');
 await assert.rejects(publishFixture(f),failure('EVIDENCE_ARTIFACT_EXISTS'));
});

test('rejects request-supplied temporary roots and temporary-home roots by default',async t=>{
 const f=qualificationFixture('/tmp'), fake=path.join('/tmp','ec-fake-home','.ec-archaitech','data');
 await assert.rejects(publishWorkPackageEvidence({relativePath:f.relativePath,evidence:f.evidence,expected:f.expected,dataDirectory:fake,allowTemporaryRootForTests:true}),failure('EVIDENCE_REQUEST_INVALID'));
 const original=os.homedir(); t.mock.method(os,'homedir',()=>path.join('/tmp','ec-temp-home-rejected'));
 await assert.rejects(publishWorkPackageEvidence({relativePath:f.relativePath,evidence:f.evidence,expected:f.expected}),failure('EVIDENCE_ROOT_INVALID'));
 assert.ok(original.length>0);
});

test('rejects macOS per-user temporary-directory roots',async t=>{
 const f=qualificationFixture('/var/folders/disposable-home'); t.mock.method(os,'homedir',()=>'/var/folders/disposable-home');
 await assert.rejects(publishWorkPackageEvidence({relativePath:f.relativePath,evidence:f.evidence,expected:f.expected}),failure('EVIDENCE_ROOT_INVALID'));
});

test('rejects symlinked root, project directory, and artifact',async t=>{
 const {home,data}=await fixtureHome(t), f=qualificationFixture(data);
 const rootPath=path.join(home,'.ec-archaitech','data'), rootBackup=path.join(home,'.ec-archaitech','data-original');
 await fs.rename(rootPath,rootBackup); await fs.symlink(rootBackup,rootPath);
 await assert.rejects(publishFixture(f),failure('EVIDENCE_ROOT_UNAVAILABLE'));
 await fs.unlink(rootPath); await fs.rename(rootBackup,rootPath);
 const projectDir=path.join(data,'qualification-evidence',f.expected.projectId); await fs.mkdir(path.dirname(projectDir),{recursive:true,mode:0o700}); await fs.symlink(home,projectDir);
 await assert.rejects(publishFixture(f),error=>error instanceof EvidenceResolutionError&&['EVIDENCE_PERMISSIONS_INVALID','EVIDENCE_DIRECTORY_UNAVAILABLE'].includes(error.code));
 await fs.unlink(projectDir); await fs.mkdir(projectDir,{mode:0o700}); await fs.chmod(projectDir,0o700);
 const target=path.join(data,f.relativePath); await fs.mkdir(path.dirname(target),{recursive:true,mode:0o700}); await fs.writeFile(path.join(home,'external.json'),canonical(f.evidence),{mode:0o600}); await fs.symlink(path.join(home,'external.json'),target);
 await assert.rejects(resolveFixture({...f,sha256:digest(Buffer.from(canonical(f.evidence)))}),failure('EVIDENCE_INTEGRITY_FAILURE'));
});

test('rejects artifact symlink and different-file replacement between lstat and no-follow open',async t=>{
 const {home,data}=await fixtureHome(t), f=qualificationFixture(data), published=await publishFixture(f), target=path.join(data,f.relativePath), outside=path.join(home,'outside.json'); f.sha256=published.sha256;
 const bytes=await fs.readFile(target); await fs.writeFile(outside,bytes,{mode:0o600});
 configureEvidenceFilesystemForTests({helperPath:nativeTestBinary,testRoot:data,testPauseAt:'artifact-before-open',onBarrier:async()=>{await fs.rename(target,`${target}.saved`);await fs.symlink(outside,target);}});
 await assert.rejects(resolveFixture(f),error=>error instanceof EvidenceResolutionError&&error.code==='EVIDENCE_INTEGRITY_FAILURE');
 assert.deepEqual(await fs.readFile(outside),bytes);
});

test('rejects a different regular file installed after artifact lstat',async t=>{
 const {data}=await fixtureHome(t), f=qualificationFixture(data), pub=await publishFixture(f), target=path.join(data,f.relativePath), backup=`${target}.original`; f.sha256=pub.sha256;
 configureEvidenceFilesystemForTests({helperPath:nativeTestBinary,testRoot:data,testPauseAt:'artifact-before-open',onBarrier:async()=>{await fs.rename(target,backup);await fs.writeFile(target,'different regular bytes',{mode:0o600});}});
 await assert.rejects(resolveFixture(f),error=>error instanceof EvidenceResolutionError&&error.code==='EVIDENCE_INTEGRITY_FAILURE');
});

test('rejects project, plan, and revision directories replaced with symlinks before artifact open',async t=>{
 for(const componentDepth of [1,2,3,4,5]){
   const {home,data}=await fixtureHome(t), f=qualificationFixture(data), published=await publishFixture(f), target=path.join(data,f.relativePath); f.sha256=published.sha256;
   const relativeParts=path.relative(data,path.dirname(target)).split(path.sep), component=path.join(data,...relativeParts.slice(0,componentDepth));
   const outside=path.join(home,`outside-${componentDepth}`), suffix=path.relative(component,path.dirname(target));
   await fs.mkdir(path.join(outside,suffix),{recursive:true,mode:0o700}); await fs.copyFile(target,path.join(outside,suffix,path.basename(target))); await fs.chmod(path.join(outside,suffix,path.basename(target)),0o600);
   await fs.rm(component,{recursive:true,force:true}); await fs.symlink(outside,component);
   await assert.rejects(resolveFixture(f),error=>error instanceof EvidenceResolutionError&&['EVIDENCE_PATH_RACE','EVIDENCE_PERMISSIONS_INVALID','EVIDENCE_INTEGRITY_FAILURE','EVIDENCE_DIRECTORY_UNAVAILABLE'].includes(error.code));
   assert.equal((await fs.stat(path.join(outside,suffix,path.basename(target)))).isFile(),true);
 }
});

test('rejects hard-linked evidence and verifies bytes from one opened handle during concurrent replacement',async t=>{
 const {home,data}=await fixtureHome(t), f=qualificationFixture(data), published=await publishFixture(f), target=path.join(data,f.relativePath), hardlink=path.join(home,'hardlink.json'); f.sha256=published.sha256;
 await fs.link(target,hardlink); await assert.rejects(resolveFixture(f),failure('EVIDENCE_INTEGRITY_FAILURE')); await fs.unlink(hardlink);
 await fs.rename(target,`${target}.verified`); await fs.writeFile(target,'unverified replacement',{mode:0o600});
 await assert.rejects(resolveFixture(f),error=>error instanceof EvidenceResolutionError&&error.code==='EVIDENCE_INTEGRITY_FAILURE');
});

test('rejects incorrect opened-file ownership metadata',async t=>{
 const {data}=await fixtureHome(t), f=qualificationFixture(data), published=await publishFixture(f), target=path.join(data,f.relativePath); f.sha256=published.sha256;
 await fs.chmod(target,0o644);
 await assert.rejects(resolveFixture(f),error=>error instanceof EvidenceResolutionError&&error.code==='EVIDENCE_INTEGRITY_FAILURE');
});

test('publication fails closed when a parent is substituted before pending-file creation',async t=>{
 const {home,data}=await fixtureHome(t), f=qualificationFixture(data), target=path.join(data,f.relativePath), project=path.join(data,'qualification-evidence',f.expected.projectId);
 const external=path.join(home,'outside-project'); await fs.mkdir(path.join(external,f.expected.planId,'r1',f.expected.workPackageId),{recursive:true,mode:0o700});
 const beforeOutside=await fs.readdir(external,{recursive:true});
 const backup=`${project}.original`, pending=target+`.pending-`;
 configureEvidenceFilesystemForTests({helperPath:nativeTestBinary,testRoot:data,testPauseAt:'directory-1',onBarrier:async()=>{await fs.rename(project,backup);await fs.symlink(external,project);}});
 await assert.rejects(publishFixture(f),error=>error instanceof EvidenceResolutionError&&error.code==='EVIDENCE_PATH_RACE');
 await fs.rm(backup,{recursive:true,force:true});
 await assert.rejects(fs.lstat(target),{code:'ENOENT'});
 assert.deepEqual((await fs.readdir(external,{recursive:true})).filter(name=>!name.endsWith(path.sep)),beforeOutside.filter(name=>!name.endsWith(path.sep)));
});

test('rejects traversal, cross-project substitution, and all incorrect bindings',async t=>{
 const {data}=await fixtureHome(t), f=qualificationFixture(data), pub=await publishFixture(f); f.sha256=pub.sha256;
 await assert.rejects(resolveFixture(f,f.expected,'qualification-evidence/../escape'),failure('EVIDENCE_PATH_INVALID'));
 await assert.rejects(resolveFixture(f,{...f.expected,projectId:'foreign-project'}),failure('EVIDENCE_PATH_INVALID'));
 const substitutions={projectIdentityDigest:'9'.repeat(64),repositoryIdentity:'github:other/repo',canonicalRepositoryRoot:'/other/repo',planId:'OTHER-PLAN',planRevision:2,planDigest:'8'.repeat(64),scopeDigest:'7'.repeat(64),exclusionsDigest:'6'.repeat(64),workPackageId:'A1P-02',definitionDigest:'5'.repeat(64),acceptanceCriteriaDigest:'4'.repeat(64)};
 for(const [field,value] of Object.entries(substitutions)) await assert.rejects(resolveFixture(f,{...f.expected,[field]:value}),error=>error instanceof EvidenceResolutionError && ['EVIDENCE_BINDING_MISMATCH','EVIDENCE_PATH_INVALID'].includes(error.code),field);
 await assert.rejects(publishWorkPackageEvidence({relativePath:f.relativePath,evidence:f.evidence,expected:{...f.expected,projectId:'foreign-project'}}),failure('EVIDENCE_BINDING_MISMATCH'));
 const evidenceSubstitutions=[['project.projectId','foreign-project'],['project.repositoryIdentity','github:foreign/repo'],['plan.planId','OTHER-PLAN'],['plan.planRevision',2],['workPackage.workPackageId','A1P-02'],['workPackage.acceptanceCriteriaDigest','9'.repeat(64)]];
 for(const [field,value] of evidenceSubstitutions){const evidence=structuredClone(f.evidence),[section,key]=field.split('.');evidence[section][key]=value;await assert.rejects(publishWorkPackageEvidence({relativePath:f.relativePath,evidence,expected:f.expected}),failure('EVIDENCE_BINDING_MISMATCH'),field);}
});

test('strictly rejects malformed, unknown, missing, duplicate, and mismatched evidence fields',async t=>{
 const {data}=await fixtureHome(t), f=qualificationFixture(data);
 const invalid=[
  {...f.evidence,unknown:true},
  Object.fromEntries(Object.entries(f.evidence).filter(([key])=>key!=='publishedAt')),
  {...f.evidence,plan:{...f.evidence.plan,unknown:'x'}},
  {...f.evidence,verification:{...f.evidence.verification,results:{exitCode:0,passed:1,failed:0}}},
  {...f.evidence,qualification:{...f.evidence.qualification,criteriaResults:[...f.evidence.qualification.criteriaResults,f.evidence.qualification.criteriaResults[0]]}},
  {...f.evidence,qualification:{...f.evidence.qualification,criteriaResults:[]}},
  {...f.evidence,verification:{...f.evidence.verification,sourceFiles:[{path:'src/a',sha256:'bad'}]}}
 ];
 for(const evidence of invalid) await assert.rejects(publishWorkPackageEvidence({relativePath:f.relativePath,evidence,expected:f.expected}),failure('EVIDENCE_SCHEMA_INVALID'));
 await assert.rejects(publishWorkPackageEvidence({relativePath:f.relativePath,evidence:'{malformed',expected:f.expected}),failure('EVIDENCE_SCHEMA_INVALID'));
 const target=path.join(data,f.relativePath); await fs.mkdir(path.dirname(target),{recursive:true,mode:0o700}); const unknown=Buffer.from(canonical({...f.evidence,unknown:true})); await fs.writeFile(target,unknown,{mode:0o600});
 await assert.rejects(resolveWorkPackageEvidence({relativePath:f.relativePath,expectedSha256:digest(unknown),expected:f.expected}),failure('EVIDENCE_SCHEMA_INVALID')); await fs.unlink(target);
 await assert.rejects(fs.lstat(target),{code:'ENOENT'});
});

test('rejects wrong directory and file permissions, modified bytes, and missing evidence',async t=>{
 const {data}=await fixtureHome(t), f=qualificationFixture(data), pub=await publishFixture(f); f.sha256=pub.sha256; const file=path.join(data,f.relativePath), dir=path.dirname(file);
 await fs.chmod(dir,0o755); await assert.rejects(resolveFixture(f),failure('EVIDENCE_PERMISSIONS_INVALID')); await fs.chmod(dir,0o700);
 await fs.chmod(file,0o644); await assert.rejects(resolveFixture(f),failure('EVIDENCE_INTEGRITY_FAILURE')); await fs.chmod(file,0o600);
 const malformed=Buffer.from('{malformed'); await fs.writeFile(file,malformed,{mode:0o600}); await assert.rejects(resolveWorkPackageEvidence({relativePath:f.relativePath,expectedSha256:digest(malformed),expected:f.expected}),failure('EVIDENCE_INTEGRITY_FAILURE'));
 await fs.writeFile(file,'modified',{mode:0o600}); await assert.rejects(resolveFixture(f),failure('EVIDENCE_INTEGRITY_FAILURE'));
 await fs.unlink(file); await assert.rejects(resolveFixture(f),failure('EVIDENCE_INTEGRITY_FAILURE'));
});

test('serializes concurrent publication to one exclusive artifact',async t=>{
 const {data}=await fixtureHome(t), f=qualificationFixture(data), outcomes=await Promise.allSettled([publishFixture(f),publishFixture(f)]);
 assert.equal(outcomes.filter(item=>item.status==='fulfilled').length,1); assert.equal(outcomes.filter(item=>item.status==='rejected').length,1);
 const success=outcomes.find(item=>item.status==='fulfilled').value; f.sha256=success.sha256; assert.equal((await resolveFixture(f)).status,'CURRENT');
});

test('reads published evidence in a fresh process and independently reconstructs SHA-256',async t=>{
 const {home,data}=await fixtureHome(t), f=qualificationFixture(data), published=await publishFixture(f), file=path.join(data,f.relativePath), raw=await fs.readFile(file);
 assert.equal(digest(raw),published.sha256); assert.equal(raw.toString('utf8'),canonical(f.evidence));
 const resolverUrl=new URL('../../src/authorization/evidence-resolver.mjs', import.meta.url).href, adapterUrl=new URL('../../src/authorization/evidence-filesystem.mjs', import.meta.url).href;
 const code=`import {resolveWorkPackageEvidence} from ${JSON.stringify(resolverUrl)}; import {configureEvidenceFilesystemForTests} from ${JSON.stringify(adapterUrl)}; configureEvidenceFilesystemForTests({helperPath:${JSON.stringify(nativeTestBinary)},testRoot:${JSON.stringify(data)} }); const i=JSON.parse(await new Promise(r=>{let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>r(s))})); const x=await resolveWorkPackageEvidence(i); process.stdout.write(JSON.stringify({status:x.status,sha256:x.sha256,evidenceId:x.evidence.evidenceId}));`;
 const input=JSON.stringify({relativePath:f.relativePath,expectedSha256:published.sha256,expected:f.expected});
 const child=spawnSync(process.execPath,['--input-type=module','-e',code],{cwd:process.cwd(),env:{...process.env,HOME:home,NODE_TEST_CONTEXT:'child'},input,encoding:'utf8'});
 assert.equal(child.status,0,child.stderr); assert.deepEqual(JSON.parse(child.stdout),{status:'CURRENT',sha256:published.sha256,evidenceId:f.evidence.evidenceId});
});

test('rejects incomplete pending artifacts and recovers after an indeterminate post-publication failure',async t=>{
 const {home,data}=await fixtureHome(t), f=qualificationFixture(data), target=path.join(data,f.relativePath); await fs.mkdir(path.dirname(target),{recursive:true,mode:0o700});
 await fs.writeFile(`${target}.pending-incomplete`,'partial',{mode:0o600});
 await assert.rejects(resolveWorkPackageEvidence({relativePath:f.relativePath,expectedSha256:'a'.repeat(64),expected:f.expected}),failure('EVIDENCE_INTEGRITY_FAILURE'));
 await fs.unlink(`${target}.pending-incomplete`);
 configureEvidenceFilesystemForTests({helperPath:nativeTestBinary,testRoot:data,testPauseAt:'after-publication',onBarrier:async()=>{throw new Error('simulated process interruption after publication');}});
 await assert.rejects(publishFixture(f),failure('EVIDENCE_PUBLICATION_INDETERMINATE'));
 const bytes=await fs.readFile(target), sha=digest(bytes); f.sha256=sha;
 assert.equal((await resolveFixture(f)).status,'CURRENT');
});

test('pre-publication process interruption leaves no final artifact and remains unreadable',async t=>{
 const {data}=await fixtureHome(t), f=qualificationFixture(data), target=path.join(data,f.relativePath);
 configureEvidenceFilesystemForTests({helperPath:nativeTestBinary,testRoot:data,testPauseAt:'before-publication',onBarrier:async()=>{throw new Error('simulated process interruption before publication');}});
 await assert.rejects(publishFixture(f),failure('EVIDENCE_TEST_INTERRUPTED'));
 await assert.rejects(fs.lstat(target),{code:'ENOENT'});
 await assert.rejects(resolveWorkPackageEvidence({relativePath:f.relativePath,expectedSha256:'a'.repeat(64),expected:f.expected}),failure('EVIDENCE_INTEGRITY_FAILURE'));
 const pending=(await fs.readdir(path.dirname(target))).filter(name=>name.startsWith('.pending-'));
 assert.equal(pending.length,1);
});

test('post-publication directory-sync failure is indeterminate and resolves from the committed artifact',async t=>{
 const {data}=await fixtureHome(t), f=qualificationFixture(data), target=path.join(data,f.relativePath);
 configureEvidenceFilesystemForTests({helperPath:nativeTestBinary,testRoot:data,testFailAt:'directory-sync'});
 await assert.rejects(publishFixture(f),failure('EVIDENCE_PUBLICATION_INDETERMINATE'));
 const bytes=await fs.readFile(target); f.sha256=digest(bytes);
 assert.equal((await resolveFixture(f)).status,'CURRENT');
});

test('legacy requirements, architecture, and plan resolver APIs remain unchanged',async t=>{
 await fixtureHome(t);
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'ec-evidence-resolver-')); t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const repositoryPath=path.join(root,'repo'); await fs.mkdir(repositoryPath); const identity=await createProjectIdentity({id:'evidence-project',repositoryPath}); const store=new RequirementsStore(root,identity);
 const confirmed = await confirmArchitectureFixture(root,identity,'REQ-1');
 const record=await store.read(); assert.equal(resolveRequirementEvidence(record,identity,['REQ-1']).requirements[0].requirementId,'REQ-1');
 const architecture=new ArchitectureDecisionStore(root,identity); await architecture.upsert({decisionId:'DEC-1',objective:'Choose bounded architecture',requirementIds:['REQ-1'],alternatives:[{id:'a',description:'Reuse',approach:'Extend existing',evidence:['repository:app.js'],affectedComponents:['workspace']},{id:'b',description:'Replace',approach:'New component',evidence:['repository:app.js'],affectedComponents:['workspace']}],selectedAlternativeId:'a',evidence:confirmed.evidence});
 assert.equal(resolveArchitectureEvidence(await architecture.read(),identity,['DEC-1']).decisions[0].decisionId,'DEC-1');
 const plans=new EngineeringPlanStore(root,identity), plan=await plans.publish({objective:'Bounded plan',requirementIds:['REQ-1'],architectureDecisionIds:['DEC-1'],tasks:[{id:'TASK-1',objective:'Verify plan',dependencies:[],acceptanceCriteria:['Independent verification passes'],verificationRequirements:['node --check app.mjs'],requiredApproval:true}],authorizedImplementationScope:{files:['app.mjs'],tasks:['TASK-1'],verificationCommands:['node --check app.mjs']},explicitExclusions:['provider execution'],permittedRoutineActions:['bounded tests'],verificationRequirements:['node --check app.mjs'],risks:['stale evidence'],assumptions:['fixture'],deliveryCriteria:['independent verification']},{expectedRevision:0});
 assert.equal(resolvePlanEvidence(plan,identity,{planRevision:1,planDigest:plan.planDigest}).planDigest,plan.planDigest);
});

test('remove disposable native test helper build', async t => { t.after(() => fs.rm(nativeTestBuild, { recursive: true, force: true })); });

// A disposable confirmation uses the same atomic requirements/discovery contract
// as the local human workflow; repository observations come from the real parser pipeline.
async function confirmArchitectureFixture(data, identity, requirementId = 'REQ-001') {
  const repo = identity.repositoryRoot;
  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'architecture-fixture', scripts: { test: 'node --test' } }));
  await fs.writeFile(path.join(repo, 'app.js'), 'export const application = "fixture";\n');
  for (const args of [['init'], ['add', 'package.json', 'app.js'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Disposable baseline']]) {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' }); if (args.includes('commit') && result.status === 1 && result.stdout.includes('nothing to commit')) continue; assert.equal(result.status, 0, result.stderr);
  }
  assert.equal((await refreshRepositoryUnderstanding({ dataDirectory: data, projectIdentity: identity })).status, 'CURRENT');
  const scan = await scanRepository(repo), scanAt = new Date().toISOString();
  const context = await collectAssistantSourceContext(repo, scan, { question: 'Choose an application architecture' });
  const investigation = summarizeRepositoryInvestigation({ projectIdentity: identity, project: { id: identity.projectId, repositoryPath: repo }, scan, scanAt, context });
  const discovery = new GuidedProjectDiscoveryStore(data, identity), requirements = new RequirementsStore(data, identity);
  const begun = await discovery.begin({ objective: 'Choose an application architecture', intent: 'improve', investigation, questions: [], expectedRevision: 0 });
  const current = await requirements.read();
  const evidence = [{ reference: 'user:objective', kind: 'user-objective', digest: begun.session.objectiveDigest, status: 'CURRENT' },
    { reference: 'repository:app.js', kind: 'repository-source', digest: crypto.createHash('sha256').update(await fs.readFile(path.join(repo, 'app.js'))).digest('hex'), status: 'CURRENT' }];
  const published = await requirements.reviseWithDiscovery({ sessionId: begun.session.sessionId,
    expectedRevision: current.revision, expectedDigest: current.integrityDigest,
    expectedDiscoveryRevision: begun.record.revision, expectedDiscoveryDigest: begun.record.integrityDigest,
    requirements: [requirementId, `${requirementId}-QUALITY`].map((id, index) => ({ requirementId: id,
      classification: index ? 'non-functional' : 'functional', text: index ? 'Preserve existing behavior' : 'Provide governed planning',
      status: 'proposed', acceptanceCriteria: ['Plan is reviewable'], sourceReferences: ['user:objective', 'repository:app.js'], evidence, unresolvedQuestions: [] })) });
  await requirements.confirmLocalWithDiscovery({ sessionId: begun.session.sessionId,
    expectedRevision: published.registry.revision, expectedDiscoveryRevision: published.discovery.revision });
  return { evidence, sessionId: begun.session.sessionId };
}
