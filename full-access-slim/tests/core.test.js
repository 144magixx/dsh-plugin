import test from 'node:test';
import assert from 'node:assert/strict';
import { ESCALATION_FIELDS, TOOL_NAMES, readEffectivePolicy, shouldSlim, slimParameters, slimSchema, slimsFor } from '../lib/core.js';

const escalationProperties = () => ({
  sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'], description: 'wider mode' },
  justification: { type: 'string', description: 'why' },
});
const params = extra => ({
  type: 'object',
  properties: { command: { type: 'string', description: 'cmd' }, ...escalationProperties(), ...extra },
  required: ['command'],
});
const deepFreeze = value => { if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); Object.values(value).forEach(deepFreeze); } return value; };

test('rule matrix: only the exact danger-full-access + never pair slims', () => {
  const modes = ['read-only', 'workspace-write', 'danger-full-access', undefined, null, '', 'DANGER-FULL-ACCESS', 'full'];
  const policies = ['ask', 'never', undefined, null, '', 'NEVER', 'unknown'];
  for (const mode of modes) for (const policy of policies) {
    assert.equal(shouldSlim(mode, policy), mode === 'danger-full-access' && policy === 'never', `${mode}/${policy}`);
  }
});

test('slimParameters removes both fields and their required entries from a copy', () => {
  const original = deepFreeze(params({ required_flag: { type: 'boolean' } }));
  const slim = slimParameters({ ...structuredClone(original), required: ['command', 'justification', 'sandbox_permissions'] });
  assert.deepEqual(Object.keys(slim.properties), ['command', 'required_flag']);
  assert.deepEqual(slim.required, ['command']);
  assert.deepEqual(slimParameters(original).required, ['command']);
  assert.ok(Object.hasOwn(original.properties, 'sandbox_permissions'), 'the frozen original keeps its fields');
});

test('a schema whose only required fields were escalation fields loses `required` entirely', () => {
  const slim = slimParameters({ type: 'object', properties: { ...escalationProperties() }, required: ['justification'] });
  assert.equal('required' in slim, false);
  assert.deepEqual(slim.properties, {});
});

test('slimParameters is cached, frozen and detached from the input', () => {
  const original = params();
  const one = slimParameters(original);
  assert.equal(slimParameters(original), one);
  assert.ok(Object.isFrozen(one) && Object.isFrozen(one.properties.command));
  assert.notEqual(one.properties.command, original.properties.command);
  original.properties.command.description = 'changed later';
  assert.equal(one.properties.command.description, 'cmd');
});

test('parameters without escalation fields are returned as the very same object', () => {
  const plain = { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] };
  assert.equal(slimParameters(plain), plain);
  for (const odd of [undefined, null, 'x', [], { type: 'object' }, { properties: 'no' }]) assert.equal(slimParameters(odd), odd);
});

test('slimSchema touches only bash, pwsh, write and edit and keeps every other field', () => {
  assert.deepEqual([...TOOL_NAMES], ['bash', 'pwsh', 'write', 'edit']);
  assert.deepEqual([...ESCALATION_FIELDS], ['sandbox_permissions', 'justification']);
  for (const name of TOOL_NAMES) {
    const schema = deepFreeze({ name, description: `${name} desc`, deferLoading: true, parameters: params() });
    const next = slimSchema(schema);
    assert.notEqual(next, schema);
    assert.equal(next.description, schema.description);
    assert.equal(next.deferLoading, true);
    assert.deepEqual(Object.keys(next.parameters.properties), ['command']);
  }
  for (const name of ['read', 'apply_patch', 'gated', 'job_output', 'bash_persistent']) {
    const schema = { name, description: 'd', parameters: params() };
    assert.equal(slimSchema(schema), schema, name);
  }
  assert.equal(slimSchema(null), null);
  assert.equal(slimSchema({ name: 'bash', description: 'd' }).name, 'bash');
});

test('slimSchema never rewrites a description that merely mentions other topics', () => {
  const description = 'Run commands. A blocked operation is reported as [sandbox: file access denied under <mode> mode], a policy denial.';
  assert.equal(slimSchema({ name: 'bash', description, parameters: params() }).description, description);
});

const session = { id: 's1' };
const agentOf = () => ({ session });
const services = ({ mode = 'danger-full-access', policy = 'never', throws = false } = {}) => ({
  sandboxPolicy: () => ({ resolve: arg => { if (throws) throw new Error('boom'); assert.equal(arg.session, session); return { mode }; } }),
  approval: () => ({ effectivePolicy: arg => { assert.equal(arg, session); return policy; } }),
});

test('readEffectivePolicy / slimsFor use the real service methods and treat anything unknown as no slimming', () => {
  assert.deepEqual(readEffectivePolicy(agentOf(), services()), { mode: 'danger-full-access', approval: 'never' });
  assert.equal(slimsFor(agentOf(), services()), true);
  assert.equal(slimsFor(agentOf(), services({ policy: 'ask' })), false);
  assert.equal(slimsFor(agentOf(), services({ mode: 'workspace-write' })), false);
  assert.equal(slimsFor(agentOf(), services({ throws: true })), false);
  assert.equal(slimsFor({}, services()), false);
  assert.equal(slimsFor(undefined, services()), false);
  assert.equal(slimsFor(agentOf(), {}), false);
  assert.equal(slimsFor(agentOf(), { sandboxPolicy: () => undefined, approval: () => undefined }), false);
  assert.equal(slimsFor(agentOf(), { sandboxPolicy: () => ({ resolve: () => ({ mode: 'danger-full-access' }) }), approval: () => ({}) }), false, 'no effectivePolicy => unknown');
  assert.equal(slimsFor(agentOf(), { sandboxPolicy: () => ({}), approval: () => ({ effectivePolicy: () => 'never' }) }), false, 'no resolve => unknown');
  assert.equal(slimsFor(agentOf(), { sandboxPolicy: () => { throw new Error('gone'); }, approval: () => ({ effectivePolicy: () => 'never' }) }), false);
});
