import test from 'node:test';
import assert from 'node:assert/strict';
import { DECORATION_TAG, apply, decorateAssemble, rawService } from '../lib/index.js';
import { TOOL_NAMES } from '../lib/core.js';

const escalation = () => ({
  sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'] },
  justification: { type: 'string' },
});
const stockTools = () => ['bash', 'pwsh', 'write', 'edit', 'read'].map(name => ({
  name, description: `${name} d`, parameters: { type: 'object', properties: { x: { type: 'string' }, ...escalation() }, required: ['x'] },
}));
const hasField = tool => 'sandbox_permissions' in tool.parameters.properties || 'justification' in tool.parameters.properties;
/** How many of the four built-in tools still carry an escalation field. */
const count = result => result.tools.filter(tool => TOOL_NAMES.includes(tool.name) && hasField(tool)).length;
const readTool = result => result.tools.find(tool => tool.name === 'read');

/** A stand-in with a prototype `assemble` like the real service: tools are produced after the "waterfall". */
function makeService() {
  const calls = [];
  class Service {
    async assemble(context, ...rest) {
      calls.push({ self: this, context, rest });
      return { sections: [{ name: 'a', text: 't' }], contexts: [], variables: { v: '1' }, tools: stockTools() };
    }
  }
  return { service: new Service(), calls, Service };
}
const live = new Map();
const hostServices = () => ({
  sandboxPolicy: () => ({ resolve: ({ session }) => ({ mode: live.get(session.id)?.mode }) }),
  approval: () => ({ effectivePolicy: session => live.get(session.id)?.policy }),
});
const agent = id => ({ id, session: { id } });
const fullNever = { mode: 'danger-full-access', policy: 'never' };

test('decorated assemble awaits the original with its own this/arguments and slims only for full-access + never', async () => {
  const { service, calls } = makeService();
  live.set('a', fullNever);
  live.set('b', { mode: 'workspace-write', policy: 'never' });
  const handle = decorateAssemble(service, hostServices());
  const context = { agent: agent('a'), scope: 'x' };
  const slim = await service.assemble(context, 'extra');
  assert.equal(calls[0].self, service);
  assert.equal(calls[0].context, context);
  assert.deepEqual(calls[0].rest, ['extra']);
  assert.equal(count(slim), 0);
  assert.ok(hasField(readTool(slim)), 'tools outside the four are untouched');
  assert.deepEqual(slim.tools.map(t => t.name), ['bash', 'pwsh', 'write', 'edit', 'read'], 'order is preserved');
  assert.equal(count(await service.assemble({ agent: agent('b') })), 4);
  assert.equal(count(await service.assemble({})), 4, 'no agent in the context => unknown');
  handle.retire();
});

test('the other fields of the assembly are carried over and tool lists are never shared', async () => {
  const { service } = makeService();
  live.set('a', fullNever);
  const inner = service.assemble;
  decorateAssemble(service, hostServices());
  const slim = await service.assemble({ agent: agent('a') });
  const baseline = await inner.call(service, { agent: agent('a') });
  assert.deepEqual(slim.sections, baseline.sections);
  assert.deepEqual(slim.variables, baseline.variables);
  assert.notEqual(slim.tools, baseline.tools);
});

test('frozen shared definition objects handed out by providers are never modified', async () => {
  const frozen = stockTools().map(tool => Object.freeze({
    ...tool,
    parameters: Object.freeze({ ...tool.parameters, properties: Object.freeze({ ...tool.parameters.properties }), required: Object.freeze([...tool.parameters.required]) }),
  }));
  const snapshot = structuredClone(frozen);
  class Service { async assemble() { return { sections: [], contexts: [], variables: {}, tools: frozen }; } }
  const service = new Service();
  live.set('a', fullNever);
  decorateAssemble(service, hostServices());
  const slim = await service.assemble({ agent: agent('a') });
  assert.deepEqual(frozen, snapshot);
  assert.equal(count(slim), 0);
  assert.equal(slim.tools.at(-1), frozen.at(-1), 'an untouched tool keeps its identity');
});

test('repeated apply/retire: no stacking, own property removed, prototype method restored', () => {
  const { service, Service } = makeService();
  const ctx = () => ({ systemPrompt: service, get: () => undefined, effect(fn) { this.dispose = fn(); } });
  for (let i = 0; i < 3; i++) {
    const c = ctx();
    apply(c);
    assert.equal(Object.hasOwn(service, 'assemble'), true);
    c.dispose();
    assert.equal(Object.hasOwn(service, 'assemble'), false);
    assert.equal(service.assemble, Service.prototype.assemble);
  }
  const first = decorateAssemble(service, hostServices());
  const decorated = service.assemble;
  const second = decorateAssemble(service, hostServices());
  assert.equal(second.reused, true);
  assert.equal(service.assemble, decorated, 'a second activation does not add another layer');
  first.retire();
  assert.equal(service.assemble, Service.prototype.assemble);
  second.retire();
  assert.equal(service.assemble, Service.prototype.assemble);
});

test('an outer wrapper added later is never overwritten; our layer degrades to a pass-through; re-enable re-binds', async () => {
  const { service } = makeService();
  live.set('a', fullNever);
  const handle = decorateAssemble(service, hostServices());
  const ours = service.assemble;
  const seen = [];
  const outer = async function (context, ...rest) { seen.push(context.agent.id); return Reflect.apply(ours, this, [context, ...rest]); };
  service.assemble = outer;
  handle.retire();
  assert.equal(service.assemble, outer);
  assert.equal(count(await service.assemble({ agent: agent('a') })), 4, 'stopped => stock');
  assert.deepEqual(seen, ['a']);
  service.assemble = ours;
  const again = decorateAssemble(service, hostServices());
  assert.equal(again.reused, true);
  assert.equal(count(await service.assemble({ agent: agent('a') })), 0);
  again.retire();
  assert.equal(Object.hasOwn(service, 'assemble'), false);
});

test('two sessions in one process get independent answers and switch live', async () => {
  const { service } = makeService();
  live.set('x', fullNever);
  live.set('y', { mode: 'danger-full-access', policy: 'ask' });
  const handle = decorateAssemble(service, hostServices());
  const both = await Promise.all([service.assemble({ agent: agent('x') }), service.assemble({ agent: agent('y') })]);
  assert.equal(count(both[0]), 0);
  assert.equal(count(both[1]), 4);
  live.set('y', fullNever);
  assert.equal(count(await service.assemble({ agent: agent('y') })), 0);
  live.set('x', { mode: 'workspace-write', policy: 'never' });
  assert.equal(count(await service.assemble({ agent: agent('x') })), 4);
  handle.retire();
});

test('failures in the decision path or odd assemblies never break assemble', async () => {
  class Service { async assemble() { return { sections: [], contexts: [], variables: {}, tools: stockTools() }; } }
  const service = new Service();
  decorateAssemble(service, { sandboxPolicy: () => { throw new Error('x'); }, approval: () => { throw new Error('y'); } });
  assert.equal(count(await service.assemble({ agent: agent('a') })), 4);
  class Odd { async assemble() { return { sections: [] }; } }
  const odd = new Odd();
  decorateAssemble(odd, hostServices());
  assert.deepEqual(await odd.assemble({ agent: agent('a') }), { sections: [] });
  class Rejecting { async assemble() { throw new Error('upstream'); } }
  const rejecting = new Rejecting();
  decorateAssemble(rejecting, hostServices());
  await assert.rejects(rejecting.assemble({ agent: agent('a') }), /upstream/);
  assert.throws(() => decorateAssemble({}, hostServices()), /not a function/);
});

test('rawService unwraps the Cordis tracing proxy and tolerates plain objects', () => {
  const raw = {};
  assert.equal(rawService({ [Symbol.for('cordis.original')]: raw }), raw);
  assert.equal(rawService(raw), raw);
  assert.equal(rawService(undefined), undefined);
  assert.equal(typeof DECORATION_TAG, 'symbol');
});
