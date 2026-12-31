import readline from 'node:readline';
import { createProjectIdentity } from '../src/platform-contracts.mjs';
import { ProposalStore, ProposalWorkflow } from '../src/proposal-workflow.mjs';

const root = process.env.R2B_ROOT;
const data = process.env.R2B_DATA;
const proposalId = process.env.R2B_ID;
const identity = await createProjectIdentity({ id: 'r2b-project', name: 'R2B fixture', repositoryPath: root });
let releaseBarrier;
const barrier = process.env.R2B_BARRIER === '1'
  ? async info => {
      process.stdout.write(`${JSON.stringify({ event: 'barrier', ...info })}\n`);
      await new Promise(resolve => { releaseBarrier = resolve; });
    }
  : null;
const store = new ProposalStore(data, identity);
if (barrier) store.publicationBarrier = barrier;
const workflow = new ProposalWorkflow({ dataDirectory: data, projectIdentity: identity, store });
const finish = code => setImmediate(() => process.exit(code));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async line => {
  if (!line.trim()) return;
  const command = JSON.parse(line);
  try {
    if (command.op === 'release') { releaseBarrier?.(); process.stdout.write('{"event":"released"}\n'); return; }
    if (command.op === 'stage') {
      const result = await workflow.runStage(proposalId, command.role ?? 'product-owner', command.requestId ? { requestId: command.requestId } : {});
      process.stdout.write(`${JSON.stringify({ event: 'result', result })}\n`, () => finish(0));
      return;
    }
    if (command.op === 'cancel') {
      const result = await workflow.cancel(proposalId, { role: command.role ?? 'product-owner', cancellationId: command.cancellationId, resources: command.resources ?? [] });
      process.stdout.write(`${JSON.stringify({ event: 'result', result })}\n`, () => finish(0));
      return;
    }
    if (command.op === 'cleanup') {
      const result = await workflow.cleanupCancellationResources(proposalId, command.cancellationId);
      process.stdout.write(`${JSON.stringify({ event: 'result', result })}\n`, () => finish(0));
      return;
    }
    if (command.op === 'exit') { rl.close(); return; }
    throw new Error('UNKNOWN_WORKER_COMMAND');
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ event: 'error', code: error.code ?? error.message })}\n`);
    finish(1);
  }
});
