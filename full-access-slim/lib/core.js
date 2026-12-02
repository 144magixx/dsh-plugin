// Pure rules for hiding the sandbox-escalation fields from model-facing tool schemas.
// Nothing here touches DSH services; lib/index.js binds it to one agent at a time.

/** Built-in tools whose model-facing schema carries the escalation pair. */
export const TOOL_NAMES = Object.freeze(['bash', 'pwsh', 'write', 'edit']);
/** The two arguments that only exist to request a wider sandbox. */
export const ESCALATION_FIELDS = Object.freeze(['sandbox_permissions', 'justification']);
export const FULL_ACCESS_MODE = 'danger-full-access';
export const NEVER_APPROVAL = 'never';

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The only combination that hides the fields: both values must be the exact strings.
 * Missing, unknown or unrecognised values keep the stock schema.
 */
export function shouldSlim(mode, approval) {
  return mode === FULL_ACCESS_MODE && approval === NEVER_APPROVAL;
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** Whether a parameters object declares at least one escalation field. */
function declaresEscalation(parameters) {
  if (!isRecord(parameters) || !isRecord(parameters.properties)) return false;
  return ESCALATION_FIELDS.some(field => Object.hasOwn(parameters.properties, field))
    || (Array.isArray(parameters.required) && parameters.required.some(field => ESCALATION_FIELDS.includes(field)));
}

const slimmedParameters = new WeakMap();

/**
 * A detached copy of a JSON-schema `parameters` object without the escalation pair, including their
 * `required` entries. The input is never modified; an input that declares neither field is returned as is.
 * Results are cached per input object and frozen, so repeated calls return the same reference.
 */
export function slimParameters(parameters) {
  if (!declaresEscalation(parameters)) return parameters;
  const cached = slimmedParameters.get(parameters);
  if (cached) return cached;
  const copy = structuredClone(parameters);
  for (const field of ESCALATION_FIELDS) delete copy.properties?.[field];
  if (Array.isArray(copy.required)) {
    copy.required = copy.required.filter(field => !ESCALATION_FIELDS.includes(field));
    if (copy.required.length === 0) delete copy.required;
  }
  deepFreeze(copy);
  slimmedParameters.set(parameters, copy);
  return copy;
}

/**
 * One model-facing schema without the escalation pair; other tools and other fields are returned untouched.
 * Stock descriptions of the four tools do not mention the fields (the rules live in the parameter descriptions
 * that are removed with them), so the description is kept verbatim.
 */
export function slimSchema(schema) {
  if (!isRecord(schema) || !TOOL_NAMES.includes(schema.name)) return schema;
  const parameters = slimParameters(schema.parameters);
  return parameters === schema.parameters ? schema : { ...schema, parameters };
}

/**
 * Resolve the decision inputs for one agent session from the services that own them. The effective sandbox mode is
 * `sandboxPolicy.resolve({ session }).mode`, the same call bash/pwsh/write/edit make before executing; the effective
 * approval policy is the approval service's own `effectivePolicy(session)`, the same value that auto-rejects asks.
 * A missing service, a missing method, a throw or a non-string value yields `undefined`, which never slims.
 */
export function readEffectivePolicy(agent, services) {
  try {
    const session = agent?.session;
    if (!session) return { mode: undefined, approval: undefined };
    const sandboxPolicy = services.sandboxPolicy?.();
    const approval = services.approval?.();
    const mode = typeof sandboxPolicy?.resolve === 'function' ? sandboxPolicy.resolve({ session })?.mode : undefined;
    const policy = typeof approval?.effectivePolicy === 'function' ? approval.effectivePolicy(session) : undefined;
    return { mode, approval: policy };
  } catch {
    return { mode: undefined, approval: undefined };
  }
}

/** Decide for one agent right now; never throws. */
export function slimsFor(agent, services) {
  const { mode, approval } = readEffectivePolicy(agent, services);
  return shouldSlim(mode, approval);
}
