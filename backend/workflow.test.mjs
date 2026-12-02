import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_ROLES, STAGES, decideWorkflowReceipt, normalizeRoles, supportsScopedAssignment, workflowRunInstructions } from './workflow.mjs';

test('every formal workflow stage can be scheduled with instructions for its scoped receipt', () => {
  const fields = {
    draft: ['evidenceIds', 'requiredChecks'], review: ['draftVersion', 'no_objections'],
    finalize: ['evidenceIds', 'draftVersion', 'requiredChecks'], execute: ['evidenceIds', 'planVersion'],
    supervise: ['planVersion', 'artifactVersion', 'passedChecks'], approve: ['planVersion', 'artifactVersion'],
  };
  for (const step of STAGES) {
    assert.equal(supportsScopedAssignment({ purpose: 'workflow', step }), true);
    for (const field of fields[step]) assert.ok(workflowRunInstructions(step).includes(field), `${step} ${field}`);
  }
  assert.equal(supportsScopedAssignment({ purpose: 'workflow', step: 'unexpected' }), false);
  assert.equal(supportsScopedAssignment({ purpose: 'daily' }), true);
});

function runWorkflow(roles = DEFAULT_ROLES, autoFinalizeEnabled = false) {
  const state = { roles, autoFinalizeEnabled };
  let step = 'draft';
  let receipts = 0;
  return {
    state,
    submit(receipt) {
      const result = decideWorkflowReceipt({
        step,
        workflow: state,
        receipt: { member: roles[step], handoffId: `handoff-${receipts + 1}`, ...receipt },
      });
      receipts += 1;
      Object.assign(state, result.patch);
      step = result.nextStep;
      return result;
    },
  };
}

test('runs the six stages and passes the same frozen artifact to the final reviewer', () => {
  const flow = runWorkflow(normalizeRoles({ execute: 'antigravity', supervise: 'deepseek' }));
  const decisions = [
    flow.submit({ evidenceIds: ['draft-1'], requiredChecks: ['total', 'line-count'] }),
    flow.submit({ draftVersion: 'draft-1', evidenceIds: ['review-1'] }),
    flow.submit({ draftVersion: 'draft-1', evidenceIds: ['plan-1'] }),
    flow.submit({ planVersion: 'plan-1', evidenceIds: ['artifact-1'] }),
    flow.submit({ planVersion: 'plan-1', artifactVersion: 'artifact-1', passedChecks: ['total', 'line-count'] }),
    flow.submit({ planVersion: 'plan-1', artifactVersion: 'artifact-1' }),
  ];
  assert.deepEqual(decisions.map(value => value.nextStep), [...STAGES.slice(1), null]);
  assert.deepEqual(decisions[4].nextEvidenceIds, ['plan-1', 'artifact-1']);
  assert.equal(decisions[5].action, 'finish');
});

test('clears a returned artifact and checks, then requires fresh supervision on the replacement', () => {
  const flow = runWorkflow();
  flow.submit({ evidenceIds: ['draft-1'] });
  flow.submit({ draftVersion: 'draft-1' });
  flow.submit({ draftVersion: 'draft-1', evidenceIds: ['plan-1'], requiredChecks: ['total', 'line-count'] });
  flow.submit({ planVersion: 'plan-1', evidenceIds: ['artifact-1'] });
  const returned = flow.submit({
    outcome: 'return', returnTo: 'execute', planVersion: 'plan-1', artifactVersion: 'artifact-1',
  });
  assert.equal(returned.nextStep, 'execute');
  assert.equal(flow.state.artifactVersion, null);
  assert.equal(flow.state.planVersion, 'plan-1');
  flow.submit({ planVersion: 'plan-1', evidenceIds: ['artifact-2'] });

  assert.throws(() => flow.submit({ planVersion: 'plan-1', artifactVersion: 'artifact-1' }), {
    code: 'WORKFLOW_VERSION_CONFLICT',
  });
  assert.throws(() => flow.submit({ member: 'codex', planVersion: 'plan-1', artifactVersion: 'artifact-2' }), {
    code: 'WORKFLOW_ROLE_CONFLICT',
  });
  assert.throws(() => flow.submit({ planVersion: 'plan-1', artifactVersion: 'artifact-2', passedChecks: ['total'] }), {
    code: 'WORKFLOW_CHECKS_PENDING',
  });
  const checked = flow.submit({
    planVersion: 'plan-1', artifactVersion: 'artifact-2', passedChecks: ['total', 'line-count'],
  });
  assert.equal(checked.patch.supervisedArtifactVersion, 'artifact-2');
  assert.equal(flow.submit({ planVersion: 'plan-1', artifactVersion: 'artifact-2' }).action, 'finish');
});

test('fast-finalizes only the exact reviewed draft authorized by the selected finalizer', () => {
  const flow = runWorkflow(DEFAULT_ROLES, true);
  flow.submit({ evidenceIds: ['draft-1'], authorizeAutoFinalize: true, requiredChecks: ['total'] });
  assert.throws(() => flow.submit({ draftVersion: 'old', outcome: 'no_objections' }), {
    code: 'WORKFLOW_VERSION_CONFLICT',
  });
  const decision = flow.submit({ draftVersion: 'draft-1', outcome: 'no_objections' });
  assert.equal(decision.nextStep, 'execute');
  assert.equal(decision.autoFinalize.planVersion, 'draft-1');
  assert.deepEqual(decision.autoFinalize.authorization, {
    draftVersion: 'draft-1', member: 'codex', handoffId: 'handoff-1',
  });
  assert.equal(decision.autoFinalize.review.handoffId, 'handoff-2');
  assert.deepEqual(decision.patch.requiredChecks, ['total']);

  const noAuthorization = runWorkflow(normalizeRoles({ finalize: 'deepseek' }), true);
  assert.throws(() => noAuthorization.submit({ evidenceIds: ['draft-1'], authorizeAutoFinalize: true }), {
    code: 'INVALID_AUTO_FINALIZE_AUTHORIZATION',
  });
  noAuthorization.submit({ evidenceIds: ['draft-1'] });
  assert.equal(noAuthorization.submit({ draftVersion: 'draft-1', outcome: 'no_objections' }).nextStep, 'finalize');
});
