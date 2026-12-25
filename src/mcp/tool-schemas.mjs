/**
 * JSON Schema definitions for all 14 built-in mp-headless MCP tools.
 */

export const MCP_TOOL_DEFINITIONS = [
  {
    name: 'mp_launch',
    description:
      'Launch a compiled WeChat Mini Program artifact (native, Taro dist/weapp, or UniApp dist/build/mp-weixin) in a fast headless session without WeChat DevTools. Returns sessionId, riskProfile, handoff, and an immediate semantic WXML snapshot with ref IDs (e1, e2, ...) ready for mp_act.',
    inputSchema: {
      type: 'object',
      required: ['artifact'],
      properties: {
        artifact: { type: 'string', description: 'Path to compiled mini-program root (or Taro project root with dist/weapp).' },
        route: { type: 'string', description: 'Optional initial route starting with "/" (defaults to app.json entry page).' },
        provider: {
          type: 'string',
          enum: ['headless-logic', 'browser-visual', 'hybrid'],
          description: 'Execution backend. Use headless-logic for fastest logic/state loops, browser-visual for real Chromium layout and PNG screenshots, or hybrid for fast headless + official-ide routing.'
        },
        device: {
          type: 'string',
          description: 'Optional device preset (e.g. "iphone-15-pro", "iphone-se", "wechat-dark", "wechat-large-font", or any Playwright device name).'
        },
        viewport: {
          type: 'object',
          description: 'Optional custom viewport { width, height }.'
        },
        colorScheme: {
          type: 'string',
          enum: ['light', 'dark'],
          description: 'Optional color scheme override ("light" or "dark").'
        },
        officialRoutes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Route glob patterns pinned to official-ide when provider="hybrid".'
        },
        hybridFallback: {
          type: 'boolean',
          description: 'When provider="hybrid", fall back to headless if official WeChat DevTools is unavailable (default: false).'
        },
        autoEscalate: {
          type: 'boolean',
          description: 'When provider="hybrid", auto-escalate blank complex pages to official-ide (default: true).'
        },
        bootMode: {
          type: 'string',
          enum: ['entry-navigate', 'direct'],
          description: 'Cold-boot strategy (default: direct when route is passed, otherwise entry-navigate).'
        },
        wechatChrome: {
          type: 'boolean',
          description: 'Render WeChat status bar + native navigation bar chrome in browser-visual screenshots (default: false; custom-navbar floating capsule is projected automatically).'
        },
        storage: { type: 'object', description: 'Initial wx.storage key-value seed.' },
        mocks: {
          type: 'array',
          description: 'wx.request mock rules [{ urlRegex?, url?, method?, response?, statusCode?, delay?, sequence?, chunks? }].',
          items: { type: 'object' }
        },
        wxApiMocks: { type: 'object', description: 'Optional wx.* API stubs (disclosed transparently).' },
        systemInfo: { type: 'object', description: 'Optional wx.getSystemInfoSync overrides (e.g. SDKVersion, platform).' },
        networkMode: { type: 'string', enum: ['mock', 'passthrough'], description: 'Network handling mode (default: mock).' },
        allowHosts: { type: 'array', items: { type: 'string' }, description: 'Mandatory host allowlist when networkMode=passthrough.' },
        initialSettleMs: { type: 'integer', description: 'Optional fixed settle wait in ms after launch (recommended >= 10000 for heavy dynamic parser pages).' },
        settleStrategy: {
          type: 'string',
          enum: ['auto', 'adaptive', 'fixed'],
          description: 'Initial page settle mode: "adaptive" waits until in-flight wx.request calls, short timers (<=500ms), and pending renders reach quiescence without stalling on long setInterval heartbeats.'
        },
        maxSettleMs: {
          type: 'integer',
          description: 'Maximum timeout in ms for settleStrategy="adaptive" (default: 4000).'
        },
        skipInitialSnapshot: { type: 'boolean', description: 'Skip building the initial semantic snapshot on launch for faster cold start on very large pages; call mp_snapshot when ready (default: false).' },
        skipRiskScan: { type: 'boolean', description: 'Skip static artifact risk file scan during launch for faster cold start (default: false).' },
        buildCommand: {
          type: 'string',
          description: 'Optional direct build command (e.g. "npm run build:weapp") remembered for mp_reload(runBuild=true). Shell metacharacters are rejected.'
        },
        buildCwd: {
          type: 'string',
          description: 'Optional working directory for buildCommand (defaults to artifact path).'
        },
        buildTimeoutMs: {
          type: 'integer',
          description: 'Optional timeout in ms for buildCommand (default: 120000).'
        }
      }
    }
  },
  {
    name: 'mp_reload',
    description:
      'Hot-reload an existing live MCP session after editing or rebuilding mini-program files. Detects artifact edits via metadata fingerprint, refreshes cached files while keeping Chromium warm, preserves mocks and storage, and returns an incremental semantic snapshot diff + reloadMs.',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        route: { type: 'string', description: 'Optional route starting with "/" to reopen (defaults to active route).' },
        preserveMocks: { type: 'boolean', description: 'Preserve request & wxApi mocks from this session (default: true).' },
        preserveStorage: { type: 'boolean', description: 'Preserve live wx.storage keys across reload (default: true).' },
        forceRefresh: {
          type: 'boolean',
          description: 'Force full disk cache refresh even if filesystem metadata appears unchanged (default: false; automatically true after runBuild/buildCommand).'
        },
        runBuild: {
          type: 'boolean',
          description: 'Run the session buildCommand (or explicit buildCommand) before reloading (default: false unless buildCommand is provided).'
        },
        buildCommand: {
          type: 'string',
          description: 'Optional direct build command to execute before reloading (shell metacharacters are rejected; failed builds keep the active session open).'
        },
        buildCwd: {
          type: 'string',
          description: 'Optional working directory override for buildCommand.'
        },
        buildTimeoutMs: {
          type: 'integer',
          description: 'Optional timeout in ms for buildCommand (default: 120000).'
        },
        snapshotMode: {
          type: 'string',
          enum: ['full', 'diff', 'none'],
          description: 'Snapshot format after reload: "diff" (default, incremental added/removed lines), "full", or "none".'
        },
        includeScreenshot: {
          type: 'boolean',
          description: 'Capture and return an inline PNG screenshot when visual provider is active (default: false).'
        },
        includeUxAudit: {
          type: 'boolean',
          description: 'Run live UX audit right after reload and return compact scorecard + topIssues in the same round-trip (default: false).'
        },
        includeHandoff: {
          type: 'boolean',
          description: 'Include structured route handoff manifest in response (default: false).'
        }
      }
    }
  },
  {
    name: 'mp_snapshot',
    description:
      'Capture a compact, low-token semantic WXML tree snapshot of the active mini-program page with fresh ref IDs (e1, e2, ...) for every interactive control, input, and custom component.',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        withinRef: { type: 'string', description: 'Optional ref ID (e.g. "e12") from a previous snapshot to capture only that component/container subtree.' },
        maxNodes: { type: 'integer', description: 'Maximum semantic nodes to emit (default: 250).' },
        includeStaticText: { type: 'boolean', description: 'Include non-interactive text nodes (default: true).' },
        includeRawWxml: { type: 'boolean', description: 'Also return raw WXML snippet (up to 16KB) for deep debugging.' }
      }
    }
  },
  {
    name: 'mp_act',
    description:
      'Perform a user action in a live mini-program session by ref (e.g. "e3" from mp_snapshot) or standard locator (selector/id/text/className/placeholder/within/nth), or navigate (navigateTo, reLaunch, switchTab, back). Automatically returns the updated semantic snapshot, route, new network requests, and any runtime errors.',
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'action'],
      properties: {
        sessionId: { type: 'string' },
        action: {
          type: 'string',
          enum: [
            'tap',
            'longpress',
            'input',
            'blur',
            'change',
            'confirm',
            'trigger',
            'scroll',
            'switchTab',
            'navigateTo',
            'reLaunch',
            'back',
            'waitText',
            'wait'
          ]
        },
        ref: {
          type: 'string',
          description:
            'Preferred element ref from the latest mp_snapshot (e.g. "e2"). Resolves directly by live data-sim-node identity across arbitrarily nested custom components.'
        },
        nodeId: {
          type: 'string',
          description: 'Optional direct data-sim-node ID locator.'
        },
        selector: {
          type: 'string',
          description:
            'WXML/CSS selector evaluated across the page and nested custom component scopes (supports WXML tag names like "picker" or "button", custom component aliases like "custom-select" or "[data-sim-component=\\"parser\\"]", #id, .class, and attribute selectors). Prefer ref from mp_snapshot for dynamic/duplicate-key subtrees.'
        },
        id: { type: 'string' },
        text: { type: 'string' },
        className: { type: 'string' },
        placeholder: { type: 'string' },
        dataKey: { type: 'string' },
        role: { type: 'string' },
        name: { type: 'string' },
        nth: { type: 'integer' },
        within: { type: 'object' },
        value: { description: 'Input or change value.' },
        event: { type: 'string', description: 'Event name when action="trigger".' },
        detail: { description: 'Event detail payload when action="trigger" or "longpress".' },
        route: { type: 'string', description: 'Target route (may include ?query) for navigateTo / reLaunch / switchTab.' },
        delta: { type: 'integer', description: 'Pages to pop when action="back" (default: 1).' },
        expected: { type: 'string', description: 'Expected text when action="waitText".' },
        timeoutMs: { type: 'integer' },
        ms: { type: 'integer', description: 'Wait duration when action="wait".' },
        scrollTop: { type: 'number' },
        reachBottom: { type: 'boolean' },
        pullDownRefresh: { type: 'boolean' },
        scrollToLower: { type: 'boolean' },
        force: { type: 'boolean', description: 'Bypass hit-test actionability check in browser-visual.' },
        includeSnapshot: { type: 'boolean', description: 'Return updated semantic snapshot after the action (default: true; set false for faster chained actions on very large pages).' },
        snapshotMode: {
          type: 'string',
          enum: ['full', 'diff', 'none'],
          description: 'Control snapshot output format: "full" (default), "diff" (incremental added/removed semantic lines with fresh refs, saves ~80-95% tokens), or "none".'
        }
      }
    }
  },
  {
    name: 'mp_inspect_state',
    description:
      'Inspect live mini-program page state: current route & query, redacted page data, wx.storage snapshot, toast/modal/navTitle, active custom component IDs, diagnostics, and unhandled Promise rejections.',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        includeRawWxml: { type: 'boolean' }
      }
    }
  },
  {
    name: 'mp_network',
    description:
      'Inspect captured wx.request network calls for a live session, including method, URL, matched mock flag, statusCode, request body, and response preview.',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        urlIncludes: { type: 'string' },
        unmatchedOnly: { type: 'boolean' },
        limit: { type: 'integer' }
      }
    }
  },
  {
    name: 'mp_screenshot',
    description:
      'Capture a Chromium DOM-projected PNG screenshot and optional layout check (noHorizontalOverflow / noOverlap / noTextTruncation) in a browser-visual session. Returns saved path and inline MCP image block so vision-capable agents can inspect the rendered UI.',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        outPath: { type: 'string', description: 'Optional PNG destination path (defaults to temp file).' },
        path: { type: 'string', description: 'Alias for outPath: optional PNG destination path (defaults to temp file).' },
        returnImage: { type: 'boolean', description: 'Include base64 PNG image content block in tool response (default: true).' },
        layoutCheck: {
          type: 'string',
          enum: ['noHorizontalOverflow', 'noOverlap', 'noTextTruncation'],
          description: 'Optional layout check to run alongside screenshot.'
        },
        includeWeChatChrome: {
          type: 'boolean',
          description: 'Temporarily include WeChat status bar + native navigation bar chrome in this screenshot capture.'
        }
      }
    }
  },
  {
    name: 'mp_ux_audit',
    description:
      'Run a live Mini Program UX & MiniTest-grade Performance Audit on the active page in a browser-visual session (horizontal overflow, tap target size, WCAG color contrast, tiny font, safe-area overlap, broken/distorted images, setData payload/burst/redundant-setdata, duplicate-network-request, and serial-request-waterfall). Returns a compact Lighthouse-style scorecard, perfAudit breakdown, actionable CSS/WXML fix suggestions, and optional inline PNG screenshot.',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        minScore: { type: 'integer', description: 'Minimum passing UX score 0-100 (default: 70).' },
        maxErrors: { type: 'integer', description: 'Maximum allowed error-level UX issues (default: 0).' },
        minTapTargetPx: { type: 'number', description: 'Minimum interactive tap target size in px (default: 36).' },
        minContrast: { type: 'number', description: 'Minimum WCAG AA contrast ratio (default: 4.5).' },
        minFontSizePx: { type: 'number', description: 'Minimum readable font size in px (default: 11).' },
        ignoreRules: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of UX rule IDs to ignore.'
        },
        includeScreenshot: {
          type: 'boolean',
          description: 'Also capture and return an inline base64 PNG screenshot alongside the UX audit issues (default: false).'
        }
      }
    }
  },
  {
    name: 'mp_mock',
    description: 'Dynamically add wx.request mock rules or update wx.storage keys in a live session without relaunching.',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        requestMocks: {
          type: 'array',
          items: { type: 'object' },
          description: 'Additional wx.request mock rules [{ urlRegex?, url?, method?, response?, statusCode?, delay? }].'
        },
        storage: { type: 'object', description: 'Key-value pairs to write via wx.setStorageSync.' }
      }
    }
  },
  {
    name: 'mp_verify_gate',
    description:
      'Execute a frozen test contract against a compiled mini-program artifact and evaluate the SHA-256 tamper-evident quality gate. Generates report.html (interactive Trace Viewer), junit.xml, pr-summary.md, and seal.json.',
    inputSchema: {
      type: 'object',
      required: ['artifact'],
      properties: {
        artifact: { type: 'string' },
        contractPath: { type: 'string', description: 'Path to schemaVersion=2 contract JSON file.' },
        contract: { type: 'object', description: 'Inline contract object (alternative to contractPath).' },
        specPath: { type: 'string', description: 'Path to a Playwright-style .spec.ts / .spec.mjs test file (alternative to contract).' },
        testDir: { type: 'string', description: 'Directory containing *.spec.{ts,mjs} test files (alternative to contract).' },
        provider: { type: 'string', enum: ['headless-logic', 'browser-visual', 'hybrid'] },
        device: { type: 'string', description: 'Optional device preset (e.g. "iphone-15-pro", "wechat-dark").' },
        viewport: { type: 'object', description: 'Optional custom viewport { width, height }.' },
        colorScheme: { type: 'string', enum: ['light', 'dark'], description: 'Optional color scheme override.' },
        officialRoutes: { type: 'array', items: { type: 'string' }, description: 'Route globs pinned to official-ide when provider="hybrid".' },
        hybridFallback: { type: 'boolean', description: 'Fall back to headless if official-ide is unavailable in hybrid mode.' },
        autoEscalate: { type: 'boolean', description: 'Auto-escalate blank complex pages in hybrid mode.' },
        wechatChrome: { type: 'boolean', description: 'Render WeChat status bar + navigation bar chrome in screenshots.' },
        outDir: { type: 'string', description: 'Run output directory (defaults to temporary directory).' },
        concurrency: { type: 'integer' },
        retries: { type: 'integer' },
        trace: { type: 'string', enum: ['on', 'off', 'retain-on-failure', 'on-first-retry'] },
        ac: { type: 'array', items: { type: 'string' } },
        cases: { type: 'array', items: { type: 'string' } },
        routes: { type: 'array', items: { type: 'string' }, description: 'Optional route glob patterns to filter cases (e.g. ["/packageAllowance/**"]).' },
        changedFiles: { type: 'array', items: { type: 'string' }, description: 'Optional changed file paths to auto-select affected routes.' },
        redaction: { type: 'object', description: 'Optional redaction config { allowlist?: string[], typedPlaceholders?: boolean }.' },
        strictMocks: { type: 'boolean' },
        failOnFlaky: { type: 'boolean' },
        enforceRiskRouting: { type: 'boolean' },
        uxAudit: { type: 'boolean', description: 'Run automated UX & MiniTest performance audit per case (requires provider="browser-visual").' },
        cpuProfile: { type: 'boolean', description: 'Capture opt-in V8 CPU profile (profiles/cpu-profile.cpuprofile) and top hot functions.' },
        minRouteCoverage: { type: 'number', description: 'Fail gate if app.json route coverage percentage is below this threshold (0-100).' },
        minUxScore: { type: 'number', description: 'Fail gate if average UX audit score is below this threshold (0-100; requires uxAudit=true).' },
        maxUxErrors: { type: 'integer', description: 'Fail gate if total error-level UX issues exceed this limit (requires uxAudit=true).' },
        failOnPerfWarnings: { type: 'boolean', description: 'Fail gate if any Mini-Program performance warning (redundant-setdata, duplicate-network-request, serial-request-waterfall, oversized/high-frequency setData) is detected.' },
        maxFastRendererFallbacks: { type: 'integer', description: 'Fail gate if fast-renderer fallback count exceeds this threshold (set 0 for strict zero-fallback).' },
        maxSingleRenderMs: { type: 'number', description: 'Fail gate if peak single render duration (ms) exceeds this budget.' },
        failOnDeadMocks: { type: 'boolean', description: 'Fail gate if any declared contract wx.request mock rule was never hit during execution.' },
        maxUnmatchedEndpoints: { type: 'integer', description: 'Fail gate if unique unmatched wx.request endpoints (excluding unmatchedAllowlist) exceed this budget.' },
        unmatchedAllowlist: { type: 'array', items: { type: 'string' }, description: 'Optional endpoint substrings/globs/regexes excluded from maxUnmatchedEndpoints (e.g. ["/error_track"]).' },
        caseTimeoutMs: { type: 'integer' }
      }
    }
  },
  {
    name: 'mp_inspect_artifact',
    description:
      'Discover pages, subpackages, Risk Profile (Skyline, native components/APIs, plugin://, WXS), and first-render semantic tree of a compiled WeChat Mini Program artifact.',
    inputSchema: {
      type: 'object',
      required: ['artifact'],
      properties: {
        artifact: { type: 'string' },
        route: { type: 'string' }
      }
    }
  },
  {
    name: 'mp_diagnose',
    description:
      'One-call root-cause diagnostic for blank screens, stalled dynamic forms, or broken flows. Aggregates unmatched wx.request calls (with ready-to-paste mock templates), missing wx.* API errors, unmounted usingComponents, diagnostics, and unhandled rejections.',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' }
      }
    }
  },
  {
    name: 'mp_export_contract',
    description:
      'Export the recorded interactive session trajectory (mocks, storage, stable locator steps, and final route/text assertions) into a validated, CI-ready schemaVersion=2 frozen contract JSON or JS SDK spec.',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        name: { type: 'string', description: 'Contract suite name.' },
        caseId: { type: 'string', description: 'Case ID (default: TC-MCP-01).' },
        ac: { type: 'string', description: 'Acceptance criterion ID (default: AC-MCP-01).' },
        title: { type: 'string', description: 'Human-readable scenario title.' },
        summary: { type: 'string', description: 'Human-readable scenario description.' },
        format: { type: 'string', enum: ['json', 'sdk'], description: 'Output format: "json" (default) or "sdk" (createSuite JS spec).' },
        includeDefaultAssertions: { type: 'boolean', description: 'Automatically append final routeAssert and observed text/request assertions (default: true).' },
        outPath: { type: 'string', description: 'Optional destination file path to write the exported contract/spec.' }
      }
    }
  },
  {
    name: 'mp_close',
    description: 'Close one live mini-program session (by sessionId) or all sessions (all: true) and optionally release pooled Chromium/artifact resources (releasePool: true).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        all: { type: 'boolean' },
        releasePool: { type: 'boolean', description: 'Also dispose warm pooled artifact caches and Chromium instances (default: false unless closeAll).' }
      }
    }
  }
];
