// Runs under the installed DSH's own runtime (ELECTRON_RUN_AS_NODE=1), which can import from app.asar.
// Real packages: cordis Context, dsh-scope, dsh-system-prompt, dsh-tools (registry + defineTool) and the native
// executor. Only the agents, the sandbox-policy service and the approval service are in-test doubles.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const base = process.env.DSH_ASAR_PACKAGES;
const load = async (pkg, file = 'lib/index.js') => import(pathToFileURL(`${base}/${pkg}/${file}`).href);
const { Context } = await load('cordis');
const { createScope, scopeTarget } = await load('dsh-scope');
const SystemPrompt = (await load('dsh-system-prompt')).default;
const tools = await load('dsh-tools');
const ToolsService = tools.default;
const nativeExecutor = await load('dsh-tool-executor-native');
const slim = await import(pathToFileURL(process.env.PLUGIN_ENTRY).href);

const root = new Context();
await root.plugin(SystemPrompt, {});
await root.plugin(ToolsService, {});
await root.plugin(nativeExecutor);

const state = { mode: 'danger-full-access', policy: 'never' };
const sessions = new Map();
const modeOf = session => (sessions.has(session.id) ? sessions.get(session.id).mode : state.mode);
const policyOf = session => (sessions.has(session.id) ? sessions.get(session.id).policy : 'never');
root.provide('sandboxPolicy', { resolve: ({ session }) => ({ mode: modeOf(session) }) });
root.provide('approval', { effectivePolicy: session => policyOf(session) ?? 'ask' });
const live = [];
root.provide('agents', { list: () => [...live] });

const escalation = {
  sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'], description: 'The narrowest wider sandbox mode.' },
  justification: { type: 'string', description: 'Required with sandbox_permissions: one sentence.' },
};
const output = { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } }, render: () => [{ type: 'text', text: 'ok' }] };
const calls = [];
const define = (name, parameters, extra = {}) => tools.defineTool({
  name, description: `${name} tool.`, parameters, output, execute: async args => { calls.push([name, args]); return { ok: true }; }, ...extra,
});
const stock = {
  bash: define('bash', { description: { type: 'string', required: true }, command: { type: 'string', required: true }, ...escalation }),
  pwsh: define('pwsh', { description: { type: 'string', required: true }, command: { type: 'string', required: true }, ...escalation }),
  write: define('write', { file_path: { type: 'string', required: true }, content: { type: 'string', required: true }, ...escalation }),
  edit: define('edit', { file_path: { type: 'string', required: true }, old_string: { type: 'string', required: true }, ...escalation }),
  read: define('read', { file_path: { type: 'string', required: true }, justification: { type: 'string', description: 'unrelated field on another tool' } }),
  gated: define('gated', { x: { type: 'string' }, ...escalation }),
};
let gateOpen = true;
for (const name of ['bash', 'pwsh', 'write', 'edit', 'read']) root.tools.register(stock[name]);
root.tools.register(stock.gated, { when: () => gateOpen });
const registered = structuredClone(Object.fromEntries(Object.entries(stock).map(([name, tool]) => [name, tool.parameters])));
for (const tool of Object.values(stock)) { Object.freeze(tool); }

async function makeAgent(id, parent) {
  const agent = { id, session: { id } };
  const scope = createScope(root, agent, parent ? { parent } : undefined);
  agent.ctx = scope.ctx;
  agent.scope = scope;
  return agent;
}
const announce = async agent => { live.push(agent); await root.serial(scopeTarget(agent, agent), 'agent/created', { agent, source: 'startup' }); };
async function schemasFor(agent) {
  const toolSet = await root.tools.resolve({ agent, modelSelection: { provider: 'p', model: 'm' }, signal: new AbortController().signal });
  try {
    const assembly = await root.systemPrompt.assemble({ scope: agent, agent, toolSet });
    return Object.fromEntries(assembly.tools.map(tool => [tool.name, tool]));
  } finally { toolSet.dispose(); }
}
const names = schema => Object.keys(schema.parameters.properties);
const hasEscalation = schema => names(schema).some(n => n === 'sandbox_permissions') || names(schema).includes('justification');
const results = [];
const check = (label, fn) => { fn(); results.push(label); };

// Agents that exist before the plugin loads (hot enable on existing sessions).
const early = await makeAgent('early');
live.push(early);
const stockOnly = await schemasFor(early);
check('stock schemas carry the escalation pair', () => {
  for (const name of ['bash', 'pwsh', 'write', 'edit', 'gated']) assert.ok(hasEscalation(stockOnly[name]), name);
  assert.deepEqual(stockOnly.bash.parameters.required, ['description', 'command']);
});

let fiber = root.plugin(slim);
await fiber;
const late = await makeAgent('late');
await announce(late);
const other = await makeAgent('other');
await announce(other);
sessions.set('other', { mode: 'workspace-write', policy: 'never' });

let a = await schemasFor(early);
check('existing agent is slimmed after hot enable (full-access + never)', () => {
  for (const name of ['bash', 'pwsh', 'write', 'edit']) {
    assert.ok(!hasEscalation(a[name]), name);
    assert.ok(!(a[name].parameters.required ?? []).some(f => ['sandbox_permissions', 'justification'].includes(f)), name);
  }
  assert.deepEqual(a.bash.parameters.required, ['description', 'command']);
  assert.deepEqual(Object.keys(a.bash.parameters.properties), ['description', 'command']);
  assert.ok(a.read.parameters.properties.justification, 'other tools untouched');
  assert.ok(hasEscalation(a.gated), 'non-listed tool untouched');
  assert.equal(a.write.description, 'write tool.');
});
const b = await schemasFor(other);
check('another session in the same process (workspace-write + never) keeps stock', () => {
  for (const name of ['bash', 'pwsh', 'write', 'edit']) assert.ok(hasEscalation(b[name]), name);
});
const c = await schemasFor(late);
check('agent created after enable is slimmed', () => assert.ok(!hasEscalation(c.bash)));

check('original registered objects are untouched and still frozen', () => {
  for (const [name, params] of Object.entries(registered)) assert.deepEqual(stock[name].parameters, params);
  assert.ok(hasEscalation({ parameters: stock.bash.parameters }));
  assert.ok(Object.isFrozen(stock.bash));
});

// Matrix: every other combination keeps stock.
const matrix = [['danger-full-access', 'ask'], ['workspace-write', 'never'], ['read-only', 'never'], ['danger-full-access', undefined], [undefined, 'never'], ['danger-full-access', 'NEVER']];
for (const [mode, policy] of matrix) {
  sessions.set('early', { mode, policy });
  const m = await schemasFor(early);
  check(`matrix ${mode}/${policy} keeps stock`, () => { for (const n of ['bash', 'pwsh', 'write', 'edit']) assert.ok(hasEscalation(m[n]), n); });
}
sessions.set('early', { mode: 'danger-full-access', policy: 'never' });
a = await schemasFor(early);
check('live switch back to full-access + never slims on the next assembly', () => assert.ok(!hasEscalation(a.bash)));

// Execution and conditions are the real ones.
const sig = new AbortController().signal;
async function run(agent, name, args) {
  const toolSet = await root.tools.resolve({ agent, modelSelection: { provider: 'p', model: 'm' }, signal: sig });
  try { return await root.tools.execute({ calls: [{ type: 'tool-call', id: 'c1', name, arguments: args }], signal: sig, agent, toolSet }); }
  finally { toolSet.dispose(); }
}
gateOpen = false;
const gatedOff = await schemasFor(early);
check('registration `when` still decides visibility', () => assert.equal(gatedOff.gated, undefined));
gateOpen = true;

// Restriction before agent creation stays honoured (we never register a tool).
const restricted = await makeAgent('restricted');
restricted.ctx.get('tools').restrict({ deny: ['bash'] });
await announce(restricted);
const r = await schemasFor(restricted);
check('a restricted tool stays hidden', () => { assert.equal(r.bash, undefined); assert.ok(!hasEscalation(r.write)); });

// A child agent keeps its own session's answer.
const child = await makeAgent('child', early);
await announce(child);
sessions.set('child', { mode: 'workspace-write', policy: 'never' });
const ch = await schemasFor(child);
check('child agent resolves its own session, not the parent\'s', () => assert.ok(hasEscalation(ch.bash)));
sessions.set('child', { mode: 'danger-full-access', policy: 'never' });
const ch2 = await schemasFor(child);
check('child agent slims by its own session', () => assert.ok(!hasEscalation(ch2.bash)));

// The assemble waterfall is not swallowed: another plugin's listener still runs and its section survives.
const stopListener = root.on('system-prompt/assemble', async (assembly, context, next) => {
  const result = await next();
  return { ...result, sections: [...result.sections, { name: 'probe:section', text: 'listener ran' }] };
});
const withListener = await root.systemPrompt.assemble({ scope: early, agent: early, toolSet: await root.tools.resolve({ agent: early, modelSelection: { provider: 'p', model: 'm' }, signal: new AbortController().signal }) });
check('waterfall listeners still run and slimming keeps their output', () => {
  assert.ok(withListener.sections.some(section => section.name === 'probe:section'));
  assert.ok(!hasEscalation(withListener.tools.find(tool => tool.name === 'bash')));
  assert.ok(Array.isArray(withListener.contexts) && typeof withListener.variables === 'object');
});
stopListener();

// An outer wrapper added after us survives our deactivation and is not overwritten.
const sp = slim.rawService(root.get('systemPrompt'));
const beforeOuter = sp.assemble;
const outerSeen = [];
const outer = async function (context, ...rest) { const out = await Reflect.apply(beforeOuter, this, [context, ...rest]); outerSeen.push(context.agent.id); return out; };
sp.assemble = outer;
await fiber.dispose();
check('outer wrapper stays installed after we stop, and we become a pass-through', () => assert.equal(sp.assemble, outer));
const stacked = await schemasFor(early);
check('stopped decoration under an outer wrapper restores stock output', () => { assert.deepEqual(outerSeen, ['early']); assert.ok(hasEscalation(stacked.bash)); });
sp.assemble = beforeOuter;
const fiberB = root.plugin(slim);
await fiberB;
const afterB = await schemasFor(early);
check('rebound decoration slims again', () => assert.ok(!hasEscalation(afterB.bash)));
await fiberB.dispose();
const afterOff = await schemasFor(early);
check('stop restores stock', () => assert.ok(hasEscalation(afterOff.bash)));
check('stop removes our own property from the instance when we were outermost', () => assert.equal(Object.hasOwn(sp, 'assemble'), false));
fiber = root.plugin(slim);
await fiber;

// Disable: schema restored, execution still works, then re-enable reuses the executor.
await fiber.dispose();
const off = await schemasFor(early);
check('disabling restores stock schemas for existing agents', () => { for (const n of ['bash', 'pwsh', 'write', 'edit']) assert.ok(hasEscalation(off[n]), n); });
const ran = await run(early, 'read', { file_path: '/tmp/x' });
check('tools still execute after disabling', () => assert.equal(ran.results[0].result.isError, false));
const fiber2 = root.plugin(slim);
await fiber2;
const again = await schemasFor(early);
check('re-enable slims again without a second executor', () => assert.ok(!hasEscalation(again.bash)));
await fiber2.dispose();
await fiber2.dispose();
const final = await schemasFor(early);
check('repeated dispose is harmless', () => assert.ok(hasEscalation(final.bash)));
console.log(JSON.stringify({ ok: true, checks: results }));
