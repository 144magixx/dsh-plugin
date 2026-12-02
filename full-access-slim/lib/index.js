import { slimSchema, slimsFor } from './core.js';

export const name = 'dsh-full-access-slim';
export const inject = ['systemPrompt'];

/**
 * Marks the decorated `assemble` this plugin leaves on a service instance. The marker is a global symbol on the
 * function so a reloaded copy of this module recognises, re-binds or retires a decoration an earlier copy installed.
 */
export const DECORATION_TAG = Symbol.for('dsh-full-access-slim.assemble');

/** Cordis hands plugins a tracing proxy; the decoration must live on the underlying instance every caller shares. */
export function rawService(service) {
  return service?.[Symbol.for('cordis.original')] ?? service;
}

/**
 * Wrap `systemPrompt.assemble` on this one service instance. In DSH 0.2.2 the `system-prompt/assemble` waterfall
 * never sees tools: `assemble()` overwrites them afterwards from the tool providers, and the agent loop logs
 * `request/header` from that returned `tools`. The returned value is therefore the only point at which the
 * model-facing schemas can change without touching registrations, executors or the shared definition objects.
 *
 * The decorator awaits the original with its own `this` and arguments, then (only for a context that names an agent
 * whose session is danger-full-access + approval never) returns a copy of the result with new schema objects for
 * the affected tools. Sections, contexts, variables and every other field are carried over by reference.
 */
export function decorateAssemble(service, services) {
  const systemPrompt = rawService(service);
  const current = systemPrompt.assemble;
  if (typeof current !== 'function') throw new TypeError('systemPrompt.assemble is not a function');
  if (current[DECORATION_TAG]) {
    current[DECORATION_TAG].bind(services);
    return { retire: () => current[DECORATION_TAG].release(), reused: true };
  }
  const original = current;
  const hadOwn = Object.hasOwn(systemPrompt, 'assemble');
  const link = { services };
  const decorated = async function assemble(context, ...rest) {
    const assembly = await Reflect.apply(original, this, [context, ...rest]);
    const active = link.services;
    if (active === undefined || !Array.isArray(assembly?.tools)) return assembly;
    let slim = false;
    try { slim = context?.agent !== undefined && slimsFor(context.agent, active); } catch { slim = false; }
    if (!slim) return assembly;
    let changed = false;
    const tools = assembly.tools.map((schema) => {
      const next = slimSchema(schema);
      if (next !== schema) changed = true;
      return next;
    });
    return changed ? { ...assembly, tools } : assembly;
  };
  decorated[DECORATION_TAG] = {
    bind(next) { link.services = next; },
    unbind() { link.services = undefined; },
    // Restore only while ours is still the outermost layer; a wrapper added after us stays intact and the
    // unbound decoration underneath it becomes a pass-through.
    release() {
      link.services = undefined;
      if (systemPrompt.assemble !== decorated) return;
      if (hadOwn) systemPrompt.assemble = original;
      else delete systemPrompt.assemble;
    },
    original,
  };
  systemPrompt.assemble = decorated;
  return { reused: false, retire: () => decorated[DECORATION_TAG].release() };
}

export function apply(ctx) {
  const services = {
    sandboxPolicy: () => ctx.get('sandboxPolicy'),
    approval: () => ctx.get('approval'),
  };
  ctx.effect(() => {
    const handle = decorateAssemble(ctx.systemPrompt, services);
    return () => handle.retire();
  });
}
