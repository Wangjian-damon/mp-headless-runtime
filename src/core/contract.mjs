export const SUPPORTED_OPS = new Set([
  'waitText',
  'waitForSelector',
  'text',
  'absentText',
  'tap',
  'longpress',
  'trigger',
  'selectorTrigger',
  'input',
  'blur',
  'change',
  'confirm',
  'scroll',
  'switchTab',
  'back',
  'extract',
  'elementCount',
  'visible',
  'hidden',
  'requestAssert',
  'routeAssert',
  'storageAssert',
  'toastAssert',
  'modalAssert',
  'navTitleAssert',
  'runtimeIdentityAssert',
  'screenshot',
  'visualDiff',
  'layoutAssert',
  'uxAudit',
  'expectAssert',
  'setKeyboardHeight',
  'wait'
]);

export const ASSERTION_OPS = new Set([
  'text',
  'absentText',
  'elementCount',
  'visible',
  'hidden',
  'requestAssert',
  'routeAssert',
  'storageAssert',
  'toastAssert',
  'modalAssert',
  'navTitleAssert',
  'runtimeIdentityAssert',
  'visualDiff',
  'layoutAssert',
  'uxAudit',
  'expectAssert'
]);

export const VISUAL_OPS = new Set(['screenshot', 'visualDiff', 'layoutAssert', 'uxAudit', 'visible', 'hidden']);

export function requiredCapabilityForOp(op) {
  if (op === 'screenshot' || op === 'visualDiff') return 'screenshot';
  if (op === 'layoutAssert' || op === 'uxAudit' || op === 'visible' || op === 'hidden') return 'layout';
  if (op === 'requestAssert') return 'requestLog';
  if (op === 'storageAssert') return 'storage';
  if (op === 'routeAssert' || op === 'back') return 'navigation';
  if (op === 'runtimeIdentityAssert') return 'runtimeIdentity';
  return 'logic';
}

/**
 * Preflight check comparing every case's steps against the selected provider's capabilities.
 * Helps catch provider/contract mismatches (e.g. running a visual contract with headless-logic)
 * immediately before burning minutes loading artifacts.
 */
export function analyzeContractCapabilities(contract, providerName, capabilities = {}) {
  const cases = Array.isArray(contract?.cases) ? contract.cases : [];
  const missingCapabilities = new Set();
  const unsupportedOps = new Set();
  const unsupportedCaseIds = [];
  let unsupportedSteps = 0;

  for (const tc of cases) {
    let caseHasUnsupported = false;
    for (const step of tc.steps || []) {
      const reqCap = requiredCapabilityForOp(step.op);
      if (!capabilities[reqCap]) {
        missingCapabilities.add(reqCap);
        unsupportedOps.add(step.op);
        unsupportedSteps += 1;
        caseHasUnsupported = true;
      }
    }
    if (caseHasUnsupported) {
      unsupportedCaseIds.push(tc.id);
    }
  }

  const unsupportedCases = unsupportedCaseIds.length;
  const needsVisual = missingCapabilities.has('screenshot') || missingCapabilities.has('layout');
  let recommendation = null;
  if (unsupportedCases > 0) {
    if (providerName === 'headless-logic' && needsVisual) {
      recommendation =
        'Switch to --provider browser-visual for contracts containing screenshot/layoutAssert/visible/hidden/visualDiff steps, or filter logic-only cases via --case / --ac.';
    } else {
      recommendation = `Select a provider supporting capabilities [${[...missingCapabilities].join(', ')}] or remove unsupported steps.`;
    }
  }

  return {
    compatible: unsupportedCases === 0,
    provider: providerName,
    totalCases: cases.length,
    compatibleCases: cases.length - unsupportedCases,
    unsupportedCases,
    unsupportedSteps,
    missingCapabilities: [...missingCapabilities],
    unsupportedOps: [...unsupportedOps],
    sampleCaseIds: unsupportedCaseIds.slice(0, 10),
    recommendation
  };
}

function hasLocator(step) {
  return (
    typeof step.text === 'string' ||
    typeof step.selector === 'string' ||
    typeof step.id === 'string' ||
    typeof step.role === 'string' ||
    typeof step.className === 'string' ||
    typeof step.placeholder === 'string' ||
    typeof step.dataKey === 'string'
  );
}

function mergeMockConfigs(...mockSources) {
  const request = [];
  const wxApi = {};
  let modal;
  let actionSheet;
  let hasAny = false;

  for (const src of mockSources) {
    if (!src || typeof src !== 'object') continue;
    hasAny = true;
    if (Array.isArray(src.request)) request.push(...src.request);
    if (src.wxApi && typeof src.wxApi === 'object') Object.assign(wxApi, src.wxApi);
    if (src.modal !== undefined) modal = src.modal;
    if (src.actionSheet !== undefined) actionSheet = src.actionSheet;
  }

  if (!hasAny) return undefined;
  const out = {};
  if (request.length > 0) out.request = request;
  if (Object.keys(wxApi).length > 0) out.wxApi = wxApi;
  if (modal !== undefined) out.modal = modal;
  if (actionSheet !== undefined) out.actionSheet = actionSheet;
  return out;
}

/**
 * Resolves contract-level shared assets (`sharedMocks`, `sharedStorage`, `beforeSteps`,
 * `presets` + per-case `extends`) and optional external config defaults into a deterministic,
 * self-contained contract ready to be executed and sealed into `contract.json`.
 */
export function resolveContractDefaults(contract, externalDefaults = null) {
  if (!contract || typeof contract !== 'object') return contract;

  const extStorage = externalDefaults?.sharedStorage;
  const extMocks = externalDefaults?.sharedMocks;
  const extBeforeSteps = Array.isArray(externalDefaults?.beforeSteps) ? externalDefaults.beforeSteps : [];

  const contractSharedStorage = contract.sharedStorage;
  const contractSharedMocks = contract.sharedMocks;
  const contractBeforeSteps = Array.isArray(contract.beforeSteps) ? contract.beforeSteps : [];
  const presets = contract.presets && typeof contract.presets === 'object' ? contract.presets : {};

  const hasComposition =
    Boolean(extStorage && Object.keys(extStorage).length) ||
    Boolean(extMocks && ((extMocks.request && extMocks.request.length) || (extMocks.wxApi && Object.keys(extMocks.wxApi).length) || extMocks.modal !== undefined || extMocks.actionSheet !== undefined)) ||
    extBeforeSteps.length > 0 ||
    Boolean(contractSharedStorage && Object.keys(contractSharedStorage).length) ||
    Boolean(contractSharedMocks) ||
    contractBeforeSteps.length > 0 ||
    Object.keys(presets).length > 0 ||
    (Array.isArray(contract.cases) && contract.cases.some((tc) => tc && tc.extends));

  if (!hasComposition) return contract;

  const resolvedCases = (contract.cases || []).map((tc) => {
    const presetNames = Array.isArray(tc.extends)
      ? tc.extends
      : typeof tc.extends === 'string' && tc.extends.trim()
      ? [tc.extends.trim()]
      : [];

    const appliedPresets = presetNames.map((name) => {
      const p = presets[name];
      if (!p || typeof p !== 'object') {
        throw new Error(`case ${tc.id} extends unknown preset: ${name}`);
      }
      return p;
    });

    const mergedStorage = {
      ...(extStorage || {}),
      ...(contractSharedStorage || {}),
      ...Object.assign({}, ...appliedPresets.map((p) => p.storage || {})),
      ...(tc.storage || {})
    };

    // Case-specific request mocks go FIRST so they take precedence over shared/fallback mocks!
    const mergedMocks = mergeMockConfigs(
      tc.mocks,
      ...appliedPresets.slice().reverse().map((p) => p.mocks),
      contractSharedMocks,
      extMocks
    );
    // For wxApi, case overrides preset overrides contractShared overrides externalDefaults
    if (mergedMocks && mergedMocks.wxApi) {
      mergedMocks.wxApi = {
        ...(extMocks?.wxApi || {}),
        ...(contractSharedMocks?.wxApi || {}),
        ...Object.assign({}, ...appliedPresets.map((p) => p.mocks?.wxApi || {})),
        ...(tc.mocks?.wxApi || {})
      };
    }
    // For modal / actionSheet, case overrides preset overrides contractShared overrides externalDefaults
    if (mergedMocks) {
      for (const field of ['modal', 'actionSheet']) {
        let val = extMocks?.[field];
        if (contractSharedMocks?.[field] !== undefined) val = contractSharedMocks[field];
        for (const p of appliedPresets) {
          if (p.mocks?.[field] !== undefined) val = p.mocks[field];
        }
        if (tc.mocks?.[field] !== undefined) val = tc.mocks[field];
        if (val !== undefined) mergedMocks[field] = val;
      }
    }

    const prependedSteps = tc.skipBeforeSteps
      ? []
      : [
          ...extBeforeSteps,
          ...contractBeforeSteps,
          ...appliedPresets.flatMap((p) => (Array.isArray(p.beforeSteps) ? p.beforeSteps : []))
        ];

    const mergedCase = {
      ...tc,
      steps: [...prependedSteps, ...(tc.steps || [])]
    };
    if (Object.keys(mergedStorage).length > 0) {
      mergedCase.storage = mergedStorage;
    }
    if (mergedMocks) {
      mergedCase.mocks = mergedMocks;
      // Preserve non-enumerable count of case-owned request mocks (before presets/sharedMocks)
      // so `failOnDeadMocks` distinguishes case-local dead rules from suite-wide shared rules
      // without changing serialized `contract.json` or its SHA-256 hash.
      const ownReqCount = Array.isArray(tc.mocks?.request) ? tc.mocks.request.length : 0;
      Object.defineProperty(mergedCase, '__ownRequestMockCount', {
        value: ownReqCount,
        enumerable: false,
        configurable: true
      });
    }
    delete mergedCase.extends;
    delete mergedCase.skipBeforeSteps;
    return mergedCase;
  });

  const out = {
    ...contract,
    cases: resolvedCases
  };
  delete out.sharedMocks;
  delete out.sharedStorage;
  delete out.beforeSteps;
  delete out.presets;
  return out;
}

export function validateContract(contract) {
  if (!contract || typeof contract !== 'object') {
    throw new Error('contract must be an object');
  }
  if (contract.schemaVersion !== 1 && contract.schemaVersion !== 2) {
    throw new Error('contract.schemaVersion must be 1 or 2');
  }
  if (!Array.isArray(contract.requirements) || contract.requirements.length === 0) {
    throw new Error('contract.requirements must be a non-empty array');
  }
  const acSet = new Set(contract.requirements);
  if (acSet.size !== contract.requirements.length || contract.requirements.some((a) => typeof a !== 'string' || !a)) {
    throw new Error('contract.requirements must contain unique non-empty strings');
  }
  if (!Array.isArray(contract.cases) || contract.cases.length === 0) {
    throw new Error('contract.cases must be a non-empty array');
  }

  const caseIds = new Set();
  for (const tc of contract.cases) {
    if (!tc || typeof tc !== 'object') throw new Error('invalid case object');
    if (typeof tc.id !== 'string' || !tc.id || caseIds.has(tc.id)) {
      throw new Error(`duplicate or invalid case.id: ${tc.id}`);
    }
    caseIds.add(tc.id);
    if (!acSet.has(tc.ac)) {
      throw new Error(`case ${tc.id} references unknown requirement: ${tc.ac}`);
    }
    if (typeof tc.route !== 'string' || !tc.route.startsWith('/')) {
      throw new Error(`case ${tc.id} route must start with '/'`);
    }
    if (!Array.isArray(tc.steps) || tc.steps.length === 0) {
      throw new Error(`case ${tc.id} must have at least one step`);
    }
    let assertionCount = 0;
    for (const [idx, step] of tc.steps.entries()) {
      if (!step || typeof step !== 'object' || !SUPPORTED_OPS.has(step.op)) {
        throw new Error(`case ${tc.id} step ${idx} unsupported op: ${step?.op}`);
      }
      if (ASSERTION_OPS.has(step.op)) {
        assertionCount += 1;
      }
      if (step.op === 'text' || step.op === 'absentText' || step.op === 'waitText') {
        if (typeof step.expected !== 'string' || !step.expected) {
          throw new Error(`case ${tc.id} step ${idx} requires non-empty expected string`);
        }
      } else if (step.op === 'tap' || step.op === 'longpress' || step.op === 'blur' || step.op === 'confirm') {
        if (!hasLocator(step)) {
          throw new Error(`case ${tc.id} step ${idx} ${step.op} requires role, text, className, placeholder, dataKey, id, or selector`);
        }
      } else if (step.op === 'trigger' || step.op === 'selectorTrigger') {
        if (!hasLocator(step) || typeof step.event !== 'string' || !step.event.trim()) {
          throw new Error(`case ${tc.id} step ${idx} ${step.op} requires locator and non-empty event name`);
        }
      } else if (step.op === 'back') {
        if (step.delta !== undefined && (!Number.isInteger(step.delta) || step.delta < 1)) {
          throw new Error(`case ${tc.id} step ${idx} back requires positive integer delta`);
        }
      } else if (step.op === 'extract') {
        if (typeof step.name !== 'string' || !step.name.trim()) {
          throw new Error(`case ${tc.id} step ${idx} extract requires non-empty name`);
        }
        if (!['request', 'storage', 'pageData', 'text', 'routeQuery'].includes(step.from)) {
          throw new Error(`case ${tc.id} step ${idx} extract.from must be request | storage | pageData | text | routeQuery`);
        }
      } else if (step.op === 'switchTab') {
        if (typeof step.route !== 'string' || !step.route.startsWith('/')) {
          throw new Error(`case ${tc.id} step ${idx} switchTab requires route starting with '/'`);
        }
      } else if (step.op === 'input') {
        if (typeof step.value !== 'string') {
          throw new Error(`case ${tc.id} step ${idx} input requires string value`);
        }
      } else if (step.op === 'change') {
        if (!hasLocator(step) || step.value === undefined) {
          throw new Error(`case ${tc.id} step ${idx} change requires locator and value`);
        }
      } else if (step.op === 'visible' || step.op === 'hidden') {
        if (!hasLocator(step)) {
          throw new Error(`case ${tc.id} step ${idx} ${step.op} requires selector, className, or text`);
        }
      } else if (step.op === 'elementCount') {
        if (typeof step.expected !== 'number' && typeof step.min !== 'number') {
          throw new Error(`case ${tc.id} step ${idx} elementCount requires numeric expected or min`);
        }
      } else if (step.op === 'requestAssert') {
        if (typeof step.urlIncludes !== 'string' || !step.urlIncludes) {
          throw new Error(`case ${tc.id} step ${idx} requestAssert requires urlIncludes`);
        }
      } else if (step.op === 'routeAssert') {
        if (typeof step.expectedRoute !== 'string' || !step.expectedRoute) {
          throw new Error(`case ${tc.id} step ${idx} routeAssert requires expectedRoute`);
        }
      } else if (step.op === 'storageAssert') {
        if (typeof step.key !== 'string' || !step.key) {
          throw new Error(`case ${tc.id} step ${idx} storageAssert requires key`);
        }
      } else if (step.op === 'toastAssert') {
        if (typeof step.expected !== 'string' && typeof step.includes !== 'string') {
          throw new Error(`case ${tc.id} step ${idx} toastAssert requires expected or includes`);
        }
      } else if (step.op === 'modalAssert') {
        if (typeof step.includes !== 'string' && typeof step.minCount !== 'number') {
          throw new Error(`case ${tc.id} step ${idx} modalAssert requires includes or minCount`);
        }
      } else if (step.op === 'navTitleAssert') {
        if (typeof step.expected !== 'string' || !step.expected) {
          throw new Error(`case ${tc.id} step ${idx} navTitleAssert requires expected`);
        }
      } else if (step.op === 'layoutAssert') {
        if (typeof step.check !== 'string' || !step.check) {
          throw new Error(`case ${tc.id} step ${idx} layoutAssert requires check`);
        }
      } else if (step.op === 'visualDiff') {
        if (typeof step.baseline !== 'string' || !step.baseline) {
          throw new Error(`case ${tc.id} step ${idx} visualDiff requires baseline path`);
        }
      }
    }
    if (assertionCount === 0) {
      throw new Error(`case ${tc.id} must contain at least one assertion step`);
    }
  }

  for (const ac of acSet) {
    if (!contract.cases.some((tc) => tc.ac === ac)) {
      throw new Error(`unmapped requirement: ${ac}`);
    }
  }
  return contract;
}
