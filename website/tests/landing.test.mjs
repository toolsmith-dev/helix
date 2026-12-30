import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createPileBody,
  stepAgentPilePhysics,
  triggerTilePop,
} from '../src/lib/agentPilePhysics.ts';
import {
  detectPlatformFromSignals,
  getAlsoForSummary,
  getDropdownOptions,
  GITHUB_RELEASES_URL,
  resolveReleaseDownloads,
} from '../src/lib/downloads.ts';
import {
  clamp,
  computeCenteredScrollTop,
  computeHeroStageMetrics,
  computeOrbitNodePose,
  computeRelayStages,
  easeInOutCubic,
  easeOutCubic,
  lerp,
  segmentProgress,
} from '../src/lib/landingMotion.ts';
import { resolveFocusTrapMove } from '../src/lib/focusTrap.ts';
import {
  buildSearchHits,
  createPagefindLoader,
  decodeExcerptEntities,
  getPagefindBundleUrl,
  getSearchShortcutHint,
  isSearchShortcut,
  normalizeBaseUrl,
  parseExcerptSegments,
} from '../src/lib/search.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const websiteRoot = path.resolve(__dirname, '..');
const distHtmlPath = path.join(websiteRoot, 'dist', 'index.html');

function assertSearchTrigger(html, pageLabel) {
  const match = html.match(
    /<button\b[^>]*data-search-trigger="true"[^>]*>([\s\S]*?)<\/button>/
  );
  assert.ok(match, `${pageLabel}: missing search trigger button`);
  const openTag = match[0].slice(0, match[0].indexOf('>'));
  assert.ok(
    openTag.includes('aria-label="Search documentation"'),
    `${pageLabel}: search trigger missing aria-label`
  );
  assert.ok(
    openTag.includes('aria-haspopup="dialog"'),
    `${pageLabel}: search trigger missing aria-haspopup`
  );
  assert.ok(
    openTag.includes('aria-keyshortcuts="Control+K Meta+K"'),
    `${pageLabel}: search trigger missing keyboard shortcut metadata`
  );
  assert.ok(match[1].includes('<svg'), `${pageLabel}: search trigger missing icon`);
  assert.ok(match[1].includes('Search'), `${pageLabel}: search trigger missing Search label`);
  assert.match(
    match[1],
    /<kbd\b[^>]*class="[^"]*\bhidden\b[^"]*\blg:inline-flex\b[^"]*"[^>]*>(?:Ctrl K|⌘K)<\/kbd>/,
    `${pageLabel}: search trigger missing desktop-gated shortcut hint`
  );
  assert.equal(
    /<kbd\b[^>]*class="[^"]*\bmd:hidden\b/.test(match[1]),
    false,
    `${pageLabel}: search shortcut hint should not show on touch/tablet widths`
  );
}

test('math helpers clamp, lerp, ease, and segment progress safely', () => {
  assert.equal(clamp(-2, 0, 1), 0);
  assert.equal(clamp(4, 0, 1), 1);
  assert.equal(clamp(Number.NaN, 0, 1), 0);
  assert.equal(lerp(10, 20, 0.5), 15);
  assert.equal(easeOutCubic(0), 0);
  assert.equal(easeOutCubic(1), 1);
  assert.equal(easeInOutCubic(0.5), 0.5);
  assert.ok(Math.abs(segmentProgress(0.25, 0.2, 0.4) - 0.25) < 1e-9);
  assert.equal(segmentProgress(0.1, 0.2, 0.4), 0);
  assert.equal(segmentProgress(0.8, 0.2, 0.4), 1);
});

test('computeOrbitNodePose orbits on ellipses and collapses cleanly into Helix core', () => {
  const orbiting = computeOrbitNodePose({
    index: 0,
    total: 5,
    ring: 'inner',
    timeSec: 0,
    collapse: 0,
    radiusX: 400,
    radiusY: 160,
  });

  const hovered = computeOrbitNodePose({
    index: 0,
    total: 5,
    ring: 'inner',
    timeSec: 0,
    collapse: 0,
    radiusX: 400,
    radiusY: 160,
    isHovered: true,
  });

  const collapsed = computeOrbitNodePose({
    index: 0,
    total: 5,
    ring: 'inner',
    timeSec: 0,
    collapse: 1,
    radiusX: 400,
    radiusY: 160,
  });

  const distOrbit = Math.hypot(orbiting.x, orbiting.y);
  const distCollapsed = Math.hypot(collapsed.x, collapsed.y);

  assert.ok(distOrbit > 100, `Expected orbiting node away from center, got ${distOrbit}`);
  assert.ok(distCollapsed < 20, `Expected collapsed node near center, got ${distCollapsed}`);
  assert.equal(orbiting.opacity, 1);
  assert.equal(collapsed.opacity, 0);
  assert.ok(hovered.scale > orbiting.scale, 'Hovered node should lift smoothly');
});

test('computeHeroStageMetrics transitions from orbit to shockwave to flat 3D workspace', () => {
  const start = computeHeroStageMetrics(0);
  const peak = computeHeroStageMetrics(0.52);
  const end = computeHeroStageMetrics(1);

  assert.equal(start.collapseProgress, 0);
  assert.equal(start.workspaceReveal, 0);
  assert.equal(start.orbitLayerOpacity, 1);
  assert.equal(start.workspaceRotateX, 22);

  assert.ok(peak.collapseProgress > 0.9, 'Orbit should nearly finish collapsing by mid-scroll');
  assert.ok(peak.shockwaveProgress > 0.2, 'Shockwave should fire at collapse climax');

  assert.equal(end.collapseProgress, 1);
  assert.equal(end.workspaceReveal, 1);
  assert.equal(end.workspaceRotateX, 0);
  assert.equal(end.workspaceTranslateY, 0);
  assert.equal(end.workspaceScale, 1);
  assert.equal(end.orbitLayerOpacity, 0);
});

test('computeRelayStages activates all four Agent Teamwork stages sequentially', () => {
  const early = computeRelayStages(0.12);
  assert.equal(early.length, 4);
  assert.ok(early[0].progress > 0, 'Planner should activate first');
  assert.equal(early[2].progress, 0, 'Remote tester should not activate yet');

  const mid = computeRelayStages(0.66);
  assert.equal(mid[0].isComplete, true);
  assert.equal(mid[1].isComplete, true);
  assert.ok(mid[2].progress > 0.3, 'Tester stage should be illuminating mid-scroll');

  const done = computeRelayStages(1);
  for (const stage of done) {
    assert.equal(stage.isComplete, true, `Stage ${stage.id} should complete at scroll end`);
  }
});

test('all ACP agent SVG assets exist in website/public/agents and website/dist/agents', () => {
  const expectedIcons = [
    'antigravity.svg',
    'claude.svg',
    'deepseek.svg',
    'devin.svg',
    'gemini.svg',
    'hermes.svg',
    'openai.svg',
    'opencode.svg',
    'jcode.svg',
    'omp.svg',
    'custom-acp.svg',
  ];

  for (const icon of expectedIcons) {
    const pubPath = path.join(websiteRoot, 'public', 'agents', icon);
    const distPath = path.join(websiteRoot, 'dist', 'agents', icon);
    assert.ok(fs.existsSync(pubPath), `Missing public icon: ${icon}`);
    assert.ok(fs.existsSync(distPath), `Missing built dist icon: ${icon}`);
  }
});

test('linux worker docs page embeds the SVG architecture diagram instead of ASCII art', () => {
  const pubSvg = path.join(websiteRoot, 'public', 'media', 'linux-worker-architecture.svg');
  const distSvg = path.join(websiteRoot, 'dist', 'media', 'linux-worker-architecture.svg');
  const docHtmlPath = path.join(
    websiteRoot,
    'dist',
    'docs',
    'linux-worker-and-virtual-displays',
    'index.html'
  );

  assert.ok(fs.existsSync(pubSvg), 'Missing public linux-worker-architecture.svg');
  assert.ok(fs.existsSync(distSvg), 'Missing built dist linux-worker-architecture.svg');
  assert.ok(fs.existsSync(docHtmlPath), 'Missing prerendered linux-worker-and-virtual-displays/index.html');

  const docHtml = fs.readFileSync(docHtmlPath, 'utf-8');
  assert.ok(
    docHtml.includes('/helix/media/linux-worker-architecture.svg'),
    'Linux worker doc should reference /helix/media/linux-worker-architecture.svg'
  );
  assert.equal(
    docHtml.includes('┌────────────────'),
    false,
    'Linux worker doc should not contain the legacy ASCII architecture diagram'
  );
});

test('search helpers normalize base paths, Pagefind bundle URLs, and shortcut hints', () => {
  assert.equal(normalizeBaseUrl('/helix/'), '/helix/');
  assert.equal(normalizeBaseUrl('/helix'), '/helix/');
  assert.equal(normalizeBaseUrl('helix'), '/helix/');
  assert.equal(normalizeBaseUrl(''), '/');
  assert.equal(normalizeBaseUrl('https://example.com/helix'), 'https://example.com/helix/');
  assert.equal(getPagefindBundleUrl('/helix/'), '/helix/pagefind/pagefind.js');
  assert.equal(getPagefindBundleUrl('/'), '/pagefind/pagefind.js');
  assert.equal(
    getSearchShortcutHint({
      platform: 'MacIntel',
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    }),
    '⌘K'
  );
  assert.equal(
    getSearchShortcutHint({
      platform: 'Win32',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    }),
    'Ctrl K'
  );
});

test('isSearchShortcut accepts physical KeyK on non-Latin layouts and rejects modifierless keys', () => {
  assert.equal(
    isSearchShortcut({ key: 'k', code: 'KeyK', ctrlKey: true }),
    true
  );
  assert.equal(
    isSearchShortcut({ key: 'k', code: 'KeyK', metaKey: true }),
    true
  );
  assert.equal(
    isSearchShortcut({ key: 'л', code: 'KeyK', ctrlKey: true }),
    true,
    'physical KeyK must match when the layout produces a non-Latin character'
  );
  assert.equal(
    isSearchShortcut({ key: 'k', code: 'Unidentified', metaKey: true }),
    true,
    'key fallback should still work when code is unavailable'
  );
  assert.equal(isSearchShortcut({ key: 'k', code: 'KeyK' }), false);
  assert.equal(isSearchShortcut({ key: 'л', code: 'KeyK', ctrlKey: true, altKey: true }), false);
  assert.equal(isSearchShortcut({ key: 'j', code: 'KeyJ', ctrlKey: true }), false);
});

test('resolveFocusTrapMove redirects Tab and Shift+Tab from body or non-tab-order elements', () => {
  // activeIndex=-1 covers <body>, elements outside the dialog, and elements
  // inside the dialog that are not in the tab order (e.g. result anchors).
  assert.deepEqual(resolveFocusTrapMove(3, -1, false), {
    preventDefault: true,
    targetIndex: 0,
  });
  assert.deepEqual(resolveFocusTrapMove(3, -1, true), {
    preventDefault: true,
    targetIndex: 2,
  });
  assert.deepEqual(resolveFocusTrapMove(3, 0, true), {
    preventDefault: true,
    targetIndex: 2,
  });
  assert.deepEqual(resolveFocusTrapMove(3, 2, false), {
    preventDefault: true,
    targetIndex: 0,
  });
  // Interior movement stays native.
  assert.deepEqual(resolveFocusTrapMove(3, 1, false), {
    preventDefault: false,
    targetIndex: null,
  });
  assert.deepEqual(resolveFocusTrapMove(3, 1, true), {
    preventDefault: false,
    targetIndex: null,
  });
  assert.deepEqual(resolveFocusTrapMove(0, -1, false), {
    preventDefault: true,
    targetIndex: null,
  });
});

test('createPagefindLoader resets failed instances so retry re-initializes Pagefind', async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'window', { value: {}, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: {}, configurable: true });

  try {
    let importCalls = 0;
    let initCalls = 0;
    let destroyCalls = 0;
    let failInit = true;
    const pagefindModule = {
      options: async () => {},
      init: async () => {
        initCalls += 1;
        if (failInit) throw new Error('503 fetching pagefind-entry.json');
      },
      search: async () => ({ results: [] }),
      destroy: async () => {
        destroyCalls += 1;
      },
    };
    const loader = createPagefindLoader(async () => {
      importCalls += 1;
      return pagefindModule;
    });

    await assert.rejects(
      loader.load('/helix/'),
      /503 fetching pagefind-entry\.json/
    );
    assert.equal(importCalls, 1);
    assert.equal(initCalls, 1);
    assert.equal(destroyCalls, 0);

    failInit = false;
    await loader.reset();
    assert.equal(destroyCalls, 1, 'reset must destroy the failed Pagefind instance');

    const loaded = await loader.load('/helix/');
    assert.equal(loaded, pagefindModule);
    assert.equal(importCalls, 2, 'retry must re-import and re-initialize');
    assert.equal(initCalls, 2, 'retry must re-run Pagefind init after reset');

    await loader.load('/helix/');
    assert.equal(importCalls, 2, 'successful loads remain cached');
    assert.equal(initCalls, 2);

    await loader.reset();
    assert.equal(destroyCalls, 2);
    await loader.load('/helix/');
    assert.equal(importCalls, 3);
    assert.equal(initCalls, 3);
  } finally {
    if (previousWindow) {
      Object.defineProperty(globalThis, 'window', previousWindow);
    } else {
      delete globalThis.window;
    }
    if (previousDocument) {
      Object.defineProperty(globalThis, 'document', previousDocument);
    } else {
      delete globalThis.document;
    }
  }
});

test('parseExcerptSegments highlights marks, decodes entities, and keeps non-mark HTML inert', () => {
  const segments = parseExcerptSegments(
    'Use <mark>Remote</mark> access &amp; &lt;TLS&gt; <script>alert(1)</script>'
  );
  assert.deepEqual(segments, [
    { text: 'Use ', highlight: false },
    { text: 'Remote', highlight: true },
    { text: ' access & <TLS> <script>alert(1)</script>', highlight: false },
  ]);
  assert.equal(
    decodeExcerptEntities('&#39;quoted&#39; &#x27;x&#x27; &nbsp; &unknown;'),
    "'quoted' 'x' \u00a0 &unknown;"
  );
  assert.deepEqual(parseExcerptSegments(''), []);
});

test('buildSearchHits flattens page hits and section deep links with category metadata and caps', () => {
  const fragments = [
    {
      url: '/helix/docs/remote-headless-pwa/',
      excerpt: 'Pair devices with <mark>remote</mark> <mark>access</mark>.',
      plain_excerpt: 'Pair devices with remote access.',
      meta: {
        title: 'Remote Access, Headless Server & Mobile PWA',
        category: 'Remote & Mobile',
      },
      sub_results: [
        {
          title: 'Remote Access, Headless Server & Mobile PWA',
          url: '/helix/docs/remote-headless-pwa/',
          excerpt: 'intro',
          plain_excerpt: 'intro',
          locations: [1],
          weighted_locations: [],
        },
        {
          title: 'Enable Remote Access',
          url: '/helix/docs/remote-headless-pwa/#enable-remote-access',
          excerpt: 'Enable <mark>remote</mark> <mark>access</mark>',
          plain_excerpt: 'Enable remote access',
          locations: [2],
          weighted_locations: [],
          anchor: { element: 'h2', id: 'enable-remote-access', location: 2 },
        },
        {
          title: 'Pair a Device',
          url: '/helix/docs/remote-headless-pwa/#pair-a-device',
          excerpt: 'Pair',
          plain_excerpt: 'Pair',
          locations: [3],
          weighted_locations: [],
          anchor: { element: 'h2', id: 'pair-a-device', location: 3 },
        },
        {
          title: 'Third Section',
          url: '/helix/docs/remote-headless-pwa/#third-section',
          excerpt: 'Third',
          plain_excerpt: 'Third',
          locations: [4],
          weighted_locations: [],
          anchor: { element: 'h3', id: 'third-section', location: 4 },
        },
      ],
      anchors: [],
      filters: { category: ['Remote & Mobile'] },
      content: '',
      word_count: 100,
    },
    {
      url: '/helix/docs/workspace-memory-mcp-browser/',
      excerpt: 'Configure <mark>mcp</mark>',
      plain_excerpt: 'Configure mcp',
      meta: {
        title: 'Workspace, Memory, MCP Servers, Browser & Permissions',
        category: 'Configuration',
      },
      sub_results: [],
      anchors: [],
      filters: { category: ['Configuration'] },
      content: '',
      word_count: 100,
    },
  ];

  const hits = buildSearchHits(fragments, { maxResults: 5, maxSectionsPerPage: 2 });
  assert.equal(hits.length, 4);
  assert.deepEqual(hits[0], {
    docTitle: 'Remote Access, Headless Server & Mobile PWA',
    category: 'Remote & Mobile',
    href: '/helix/docs/remote-headless-pwa/',
    excerpt: 'Pair devices with <mark>remote</mark> <mark>access</mark>.',
  });
  assert.equal(hits[1].docTitle, 'Remote Access, Headless Server & Mobile PWA');
  assert.equal(hits[1].category, 'Remote & Mobile');
  assert.equal(hits[1].sectionTitle, 'Enable Remote Access');
  assert.equal(hits[1].href, '/helix/docs/remote-headless-pwa/#enable-remote-access');
  assert.equal(hits[2].sectionTitle, 'Pair a Device');
  assert.equal(hits[3].docTitle, 'Workspace, Memory, MCP Servers, Browser & Permissions');
  assert.equal(hits[3].category, 'Configuration');

  const capped = buildSearchHits(fragments, { maxResults: 2, maxSectionsPerPage: 1 });
  assert.equal(capped.length, 2);
  assert.equal(capped[1].sectionTitle, 'Enable Remote Access');
});

test('prerendered docs and landing pages expose the search trigger and docs Pagefind markup', () => {
  const docsIndex = JSON.parse(
    fs.readFileSync(path.join(websiteRoot, 'content', 'docs', 'index.json'), 'utf-8')
  );
  for (const article of docsIndex.articles) {
    const docHtmlPath = path.join(
      websiteRoot,
      'dist',
      'docs',
      article.slug,
      'index.html'
    );
    assert.ok(fs.existsSync(docHtmlPath), `Missing prerendered doc: ${article.slug}`);
    const html = fs.readFileSync(docHtmlPath, 'utf-8');
    assertSearchTrigger(html, article.slug);
    assert.ok(html.includes('data-pagefind-body'), `${article.slug}: missing data-pagefind-body`);
    assert.match(
      html,
      /<h1\b[^>]*data-pagefind-meta="title"[^>]*>/,
      `${article.slug}: h1 missing data-pagefind-meta="title"`
    );
    assert.ok(
      html.includes('data-pagefind-meta="category"'),
      `${article.slug}: missing category metadata`
    );
    assert.ok(
      html.includes('data-pagefind-filter="category"'),
      `${article.slug}: missing category filter`
    );
    assert.match(
      html,
      /<header\b[^>]*data-pagefind-ignore="all"/,
      `${article.slug}: navbar missing data-pagefind-ignore`
    );
    assert.match(
      html,
      /<footer\b[^>]*data-pagefind-ignore="all"/,
      `${article.slug}: footer missing data-pagefind-ignore`
    );
    assert.match(
      html,
      /<aside\b[^>]*id="docs-sidebar-nav"[^>]*data-pagefind-ignore="all"/,
      `${article.slug}: docs sidebar missing data-pagefind-ignore`
    );
    assert.match(
      html,
      /<article\b[^>]*class="[^"]*doc-prose[^"]*"[\s\S]*?<h2\b[^>]*\bid="[^"]+"/,
      `${article.slug}: doc section heading with id missing`
    );
  }

  const landingHtml = fs.readFileSync(distHtmlPath, 'utf-8');
  assertSearchTrigger(landingHtml, 'landing');
  assert.equal(
    landingHtml.includes('data-pagefind-body'),
    false,
    'Landing page must stay out of the docs search index'
  );
  assert.equal(
    landingHtml.includes('data-pagefind-meta="title"'),
    false,
    'Landing page must not emit doc Pagefind metadata'
  );
  assert.equal(
    landingHtml.includes('role="dialog"'),
    false,
    'Search modal should only mount in the browser after opening'
  );
});

test('prerendered docs heading anchors are visible copy-link buttons matching headings and TOC', () => {
  const docHtmlPath = path.join(
    websiteRoot,
    'dist',
    'docs',
    'remote-headless-pwa',
    'index.html'
  );
  assert.ok(fs.existsSync(docHtmlPath), 'Missing prerendered remote-headless-pwa/index.html');
  const docHtml = fs.readFileSync(docHtmlPath, 'utf-8');

  const articleMatch = docHtml.match(
    /<article\b[^>]*class="[^"]*\bdoc-prose\b[^"]*"[^>]*>([\s\S]*?)<\/article>/
  );
  assert.ok(articleMatch, 'Missing doc-prose article container');

  const tocMatch = docHtml.match(
    /<nav\b[^>]*aria-label="Table of contents"[^>]*>([\s\S]*?)<\/nav>/
  );
  assert.ok(tocMatch, 'Missing Table of contents navigation');
  const tocIds = new Set(
    [...tocMatch[1].matchAll(/href="#([^"]+)"/g)].map((match) => match[1])
  );
  assert.ok(tocIds.size > 0, 'Table of contents should contain section links');

  const headings = [...articleMatch[1].matchAll(/<h([23])\b([^>]*)>([\s\S]*?)<\/h\1>/g)];
  assert.ok(headings.length >= 2, 'Expected multiple h2/h3 sections in remote-headless-pwa');

  for (const [, level, attrs, innerHtml] of headings) {
    const idMatch = attrs.match(/\bid="([^"]+)"/);
    assert.ok(idMatch, `h${level} heading is missing an id: ${innerHtml.slice(0, 80)}`);
    const id = idMatch[1];

    const anchorMatch = innerHtml.match(/<a\b([^>]*)>([\s\S]*?)<\/a>\s*$/);
    assert.ok(anchorMatch, `Heading #${id} is missing its trailing anchor`);
    const [, anchorAttrs, anchorHtml] = anchorMatch;

    assert.match(anchorAttrs, /\bclass="heading-anchor"/, `Heading #${id} anchor class mismatch`);
    assert.ok(
      anchorAttrs.includes(`data-copy-heading-link="${id}"`),
      `Heading #${id} anchor is missing matching data-copy-heading-link`
    );
    assert.ok(
      anchorAttrs.includes(`href="#${id}"`),
      `Heading #${id} anchor is missing matching href`
    );
    const ariaLabelMatch = anchorAttrs.match(/\baria-label="([^"]+)"/);
    assert.ok(
      ariaLabelMatch?.[1].startsWith('Copy link to '),
      `Heading #${id} anchor needs a descriptive aria-label`
    );
    assert.ok(
      anchorAttrs.includes('title="Copy link to section"'),
      `Heading #${id} anchor needs a title`
    );
    assert.equal(
      /\bopacity-0\b/.test(anchorAttrs),
      false,
      `Heading #${id} anchor must not be hidden with opacity-0`
    );
    assert.match(
      anchorHtml,
      /<svg\b[^>]*class="heading-anchor-icon"[^>]*>[\s\S]*?<path\b[^>]*\bd="[^"]+"[\s\S]*?<\/svg>/,
      `Heading #${id} anchor is missing its link icon SVG`
    );
    assert.match(
      anchorHtml,
      /<svg\b[^>]*class="heading-anchor-check"[^>]*>[\s\S]*?<path\b[^>]*\bd="[^"]+"[\s\S]*?<\/svg>/,
      `Heading #${id} anchor is missing its copied check icon SVG`
    );
    assert.ok(tocIds.has(id), `Heading #${id} is not linked by any Table of contents anchor`);
  }

  const assetsDir = path.join(websiteRoot, 'dist', 'assets');
  const cssFile = fs
    .readdirSync(assetsDir)
    .find(
      (name) =>
        name.endsWith('.css') &&
        fs.readFileSync(path.join(assetsDir, name), 'utf-8').includes('heading-anchor')
    );
  assert.ok(cssFile, 'Built CSS asset with heading-anchor rules not found');
  const css = fs.readFileSync(path.join(assetsDir, cssFile), 'utf-8');
  const headingAnchorRules = [...css.matchAll(/\.heading-anchor[^{}]*\{([^}]*)\}/g)];
  assert.ok(headingAnchorRules.length > 0, 'Built CSS is missing heading-anchor rules');
  for (const [, declarations] of headingAnchorRules) {
    assert.equal(
      /(?:^|;)\s*opacity\s*:\s*0(?:\D|$)/.test(declarations),
      false,
      'Built heading-anchor CSS must not hide anchors with opacity: 0'
    );
  }
  assert.ok(
    /\.heading-anchor\.is-copied[^{}]*\{[^}]*color:/.test(css),
    'Built CSS is missing copied heading-anchor state'
  );
});

test('prerendered landing page HTML includes orbital ACP agents, interactive sections, and videos', () => {
  assert.ok(fs.existsSync(distHtmlPath), 'website/dist/index.html must exist (run npm run build)');
  const html = fs.readFileSync(distHtmlPath, 'utf-8');

  // Hero & orbital collapse centerpiece
  assert.ok(html.includes('Every Coding Agent.'), 'Hero headline line 1 missing');
  assert.ok(html.includes('Collapsed into Helix.'), 'Hero headline line 2 missing');
  assert.ok(html.includes('Download Helix'), 'Hero prominent download button missing');
  assert.ok(
    html.includes('Windows · Apple Silicon · Intel · Linux'),
    'Hero platform selector caption missing'
  );
  assert.ok(html.includes('Collapse into Helix'), 'Interactive collapse button missing');
  assert.ok(html.includes('HELIX CORE'), 'Helix Core center emblem label missing');

  // All 12 flagship ACP agent profiles rendered in SSR
  for (const agentName of [
    'Claude Code',
    'Codex',
    'Antigravity',
    'Gemini CLI',
    'Devin Cloud',
    'OpenCode',
    'Hermes',
    'DeepSeek',
    'Devin CLI',
    'Jcode',
    'Oh My Pi',
    'Custom ACP',
  ]) {
    assert.ok(html.includes(agentName), `Missing ACP agent in rendered HTML: ${agentName}`);
  }

  // Interactive sections & anchor IDs expected by Navbar & Footer
  for (const anchorId of [
    'id="hero"',
    'id="captains"',
    'id="modes-and-board"',
    'id="connectors"',
    'id="agents"',
    'id="teamwork-relay"',
    'id="promo-cinema"',
    'id="demos"',
    'id="capabilities"',
    'id="quickstart"',
    'id="faq"',
  ]) {
    assert.ok(html.includes(anchorId), `Missing expected section anchor: ${anchorId}`);
  }

  // Flagship pillars: Workspace & Project Captains, Simple & Advanced Mode + Mission Control, Telegram Connectors
  assert.ok(html.includes('Workspace &amp; Project Captains'), 'Captains pillar heading missing');
  assert.ok(html.includes('Zero-Token Conditional Wakeups'), 'Zero-token wakeups highlight missing');
  assert.ok(html.includes('Mission Control'), 'Mission Control Board section missing');
  assert.ok(html.includes('Simple Mode'), 'Simple Mode toggle missing');
  assert.ok(html.includes('Advanced Mode'), 'Advanced Mode toggle missing');
  assert.ok(html.includes('Telegram &amp; Messaging Connectors'), 'Telegram connectors pillar missing');
  assert.ok(
    html.includes('/helix/docs/captains-and-simple-mode/'),
    'Canonical link to captains-and-simple-mode missing'
  );
  assert.ok(
    html.includes('/helix/docs/mission-control-board/'),
    'Canonical link to mission-control-board missing'
  );
  assert.ok(
    html.includes('/helix/docs/messaging-connectors-telegram/'),
    'Canonical link to messaging-connectors-telegram missing'
  );
  assert.ok(
    html.includes('/helix/docs/resources-and-worktrees/'),
    'Canonical link to resources-and-worktrees missing'
  );

  // Key interactive features
  assert.ok(html.includes('Context preserved'), 'Live /model hot-swap preview missing');
  assert.ok(html.includes('Mix agents across worktrees'), 'Teamwork relay heading missing');
  assert.ok(html.includes('Close the laptop.'), 'Remote headless & Mobile PWA heading missing');
  assert.ok(html.includes('Live Theme Preview'), 'Interactive Helix Theme preview missing');
  assert.ok(html.includes('Your agents deserve'), 'Final kinetic CTA missing');

  // All 4 showcase videos remain properly embedded with posters and VTT captions
  for (const videoFile of [
    'helix-promo.mp4',
    'demo-unified-harness.mp4',
    'demo-agent-teamwork.mp4',
    'demo-remote-headless.mp4',
  ]) {
    assert.ok(html.includes(`/helix/media/${videoFile}`), `Missing video embed: ${videoFile}`);
  }
});

test('gradient bg-clip-text display headings include descender padding so glyphs never clip', () => {
  const html = fs.readFileSync(distHtmlPath, 'utf-8');
  const clipMatches = html.match(/class="[^"]*bg-clip-text[^"]*"/g) || [];
  assert.ok(clipMatches.length >= 5, `Expected at least 5 bg-clip-text headings, found ${clipMatches.length}`);
  for (const cls of clipMatches) {
    assert.ok(
      cls.includes('pb-[') || cls.includes('pb-2'),
      `bg-clip-text class missing descender bottom padding: ${cls}`
    );
  }
});

test('rendered landing page contains no em dashes', () => {
  const html = fs.readFileSync(distHtmlPath, 'utf-8');
  assert.equal(html.includes('—'), false, 'Landing page HTML should not contain em dashes');
});

test('social preview og-image.png is 1280x640, under 1 MB, and wired into OpenGraph and Twitter Card meta tags', () => {
  const pubOg = path.join(websiteRoot, 'public', 'og-image.png');
  const distOg = path.join(websiteRoot, 'dist', 'og-image.png');
  assert.ok(fs.existsSync(pubOg), 'Missing website/public/og-image.png');
  assert.ok(fs.existsSync(distOg), 'Missing website/dist/og-image.png');

  const png = fs.readFileSync(distOg);
  assert.equal(png.toString('ascii', 1, 4), 'PNG', 'og-image.png must be a valid PNG');
  assert.equal(png.readUInt32BE(16), 1280, 'og-image.png width must be 1280px');
  assert.equal(png.readUInt32BE(20), 640, 'og-image.png height must be 640px');
  assert.ok(png.length < 1024 * 1024, `og-image.png must be under 1 MB (got ${png.length} bytes)`);

  const html = fs.readFileSync(distHtmlPath, 'utf-8');
  const expectedOgUrl = 'https://toolsmith-dev.github.io/helix/og-image.png';
  assert.ok(
    html.includes(`<meta property="og:image" content="${expectedOgUrl}" />`),
    'Missing canonical og:image meta tag'
  );
  assert.ok(
    html.includes('<meta property="og:image:width" content="1280" />'),
    'Missing og:image:width=1280 meta tag'
  );
  assert.ok(
    html.includes('<meta property="og:image:height" content="640" />'),
    'Missing og:image:height=640 meta tag'
  );
  assert.ok(
    html.includes('property="og:image:alt"'),
    'Missing og:image:alt meta tag'
  );
  assert.ok(
    html.includes('<meta name="twitter:card" content="summary_large_image" />'),
    'Missing twitter:card=summary_large_image meta tag'
  );
  assert.ok(
    html.includes(`<meta name="twitter:image" content="${expectedOgUrl}" />`),
    'Missing canonical twitter:image meta tag'
  );
});

test('computeCenteredScrollTop centers sections that fit below sticky header and falls back cleanly', () => {
  // Section of height 700px inside 900px viewport with 56px header -> available 844px, extra 144px -> 72px margin
  assert.equal(computeCenteredScrollTop(5000, 700, 900, 56, 12), 5000 - 56 - 72);
  // Section taller than viewport -> align neatly below header with minTopPadding
  assert.equal(computeCenteredScrollTop(5000, 1000, 800, 56, 12), 5000 - 56 - 12);
  // Never scroll to a negative offset
  assert.equal(computeCenteredScrollTop(20, 400, 900, 56, 12), 0);
});

test('agent pile physics reacts to cursor sweep, collides neighbors, and springs home cleanly', () => {
  const a = createPileBody('claude', 120, 180, 80, -10);
  const b = createPileBody('codex', 190, 180, 80, 8);
  const bounds = { width: 480, height: 248 };

  // Fast mouse sweep through tile A imparts momentum and glow
  const activePointer = { active: true, x: 112, y: 184, vx: 650, vy: -220, draggingId: null };
  for (let i = 0; i < 6; i++) {
    stepAgentPilePhysics([a, b], activePointer, bounds, 1 / 60);
  }
  assert.ok(Math.hypot(a.vx, a.vy) > 40, 'Swept tile should gain noticeable velocity');
  assert.ok(a.glow > 0.2, 'Swept tile should illuminate');

  // Click pop bounces tile upward and spins it
  triggerTilePop(b, -1);
  assert.ok(b.vy < -200, 'Popped tile should launch upward');
  assert.ok(b.angularVelocity < -3, 'Popped tile should spin');

  // After pointer leaves, spring smoothly brings tiles back home and keeps them within bounds
  const idlePointer = { active: false, x: 0, y: 0, vx: 0, vy: 0, draggingId: null };
  for (let i = 0; i < 240; i++) {
    stepAgentPilePhysics([a, b], idlePointer, bounds, 1 / 60);
    assert.ok(a.x >= a.radius && a.x <= bounds.width - a.radius, 'Tile A stays inside X bounds');
    assert.ok(b.y >= b.radius && b.y <= bounds.height - b.radius, 'Tile B stays inside Y bounds');
  }
  assert.ok(Math.hypot(a.x - a.homeX, a.y - a.homeY) < 4, 'Tile A should settle back home');
  assert.ok(Math.hypot(b.x - b.homeX, b.y - b.homeY) < 4, 'Tile B should settle back home');
});

test('detectPlatformFromSignals identifies Windows, macOS Silicon/Intel, Linux, and mobile fallback', () => {
  assert.equal(
    detectPlatformFromSignals({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32' }),
    'windows'
  );
  assert.equal(
    detectPlatformFromSignals({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      platform: 'MacIntel',
      uaDataPlatform: 'macOS',
      uaDataArchitecture: 'arm',
    }),
    'macos-arm64'
  );
  assert.equal(
    detectPlatformFromSignals({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      platform: 'MacIntel',
      uaDataPlatform: 'macOS',
      uaDataArchitecture: 'x86',
    }),
    'macos-x64'
  );
  assert.equal(
    detectPlatformFromSignals({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      platform: 'MacIntel',
    }),
    'macos-arm64'
  );
  assert.equal(
    detectPlatformFromSignals({
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
      platform: 'Linux x86_64',
    }),
    'linux-appimage'
  );
  assert.equal(
    detectPlatformFromSignals({
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
      platform: 'iPhone',
    }),
    null
  );
  assert.equal(
    detectPlatformFromSignals({
      userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)',
      platform: 'Linux armv8l',
    }),
    null
  );
  assert.equal(
    detectPlatformFromSignals({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      platform: 'MacIntel',
      maxTouchPoints: 5,
    }),
    null
  );
});

test('download dropdown ordering and summary adapt cleanly to detected platform', () => {
  assert.equal(getAlsoForSummary('windows'), 'Also for Apple Silicon · Intel · Linux');
  const winOptions = getDropdownOptions('windows').map((o) => o.id);
  assert.equal(winOptions.includes('windows'), false);
  assert.equal(winOptions[0], 'macos-arm64');

  const macOptions = getDropdownOptions('macos-arm64').map((o) => o.id);
  assert.equal(macOptions[0], 'macos-x64');
  assert.equal(macOptions[1], 'windows');

  const linuxOptions = getDropdownOptions('linux-appimage').map((o) => o.id);
  assert.equal(linuxOptions[0], 'linux-deb');
  assert.equal(linuxOptions[1], 'linux-rpm');

  assert.equal(getDropdownOptions(null).length, 6);
});

test('resolveReleaseDownloads maps direct Tauri assets, ignores .sig files, and falls back safely', () => {
  const resolved = resolveReleaseDownloads({
    tag_name: 'v0.1.98',
    html_url: 'https://github.com/toolsmith-dev/helix/releases/tag/v0.1.98',
    assets: [
      {
        name: 'Helix_0.1.98_x64-setup.exe.sig',
        browser_download_url: 'https://example.com/Helix_0.1.98_x64-setup.exe.sig',
      },
      {
        name: 'Helix_0.1.98_x64-setup.exe',
        browser_download_url: 'https://example.com/Helix_0.1.98_x64-setup.exe',
      },
      {
        name: 'Helix_0.1.98_x64.dmg',
        browser_download_url: 'https://example.com/Helix_0.1.98_x64.dmg',
      },
      {
        name: 'Helix_0.1.98_amd64.AppImage.sig',
        browser_download_url: 'https://example.com/Helix_0.1.98_amd64.AppImage.sig',
      },
      {
        name: 'Helix_0.1.98_amd64.AppImage',
        browser_download_url: 'https://example.com/Helix_0.1.98_amd64.AppImage',
      },
      {
        name: 'Helix_0.1.98_amd64.deb',
        browser_download_url: 'https://example.com/Helix_0.1.98_amd64.deb',
      },
      {
        name: 'Helix-0.1.98-1.x86_64.rpm',
        browser_download_url: 'https://example.com/Helix-0.1.98-1.x86_64.rpm',
      },
    ],
  });

  assert.equal(resolved.version, 'v0.1.98');
  assert.equal(resolved.urls.windows, 'https://example.com/Helix_0.1.98_x64-setup.exe');
  assert.equal(resolved.directFlags.windows, true);
  assert.equal(resolved.urls['macos-x64'], 'https://example.com/Helix_0.1.98_x64.dmg');
  assert.equal(resolved.directFlags['macos-x64'], true);
  // Missing aarch64.dmg should fall back to the release page rather than serving a wrong arch
  assert.equal(
    resolved.urls['macos-arm64'],
    'https://github.com/toolsmith-dev/helix/releases/tag/v0.1.98'
  );
  assert.equal(resolved.directFlags['macos-arm64'], false);
  assert.equal(resolved.urls['linux-appimage'], 'https://example.com/Helix_0.1.98_amd64.AppImage');
  assert.equal(resolved.urls['linux-deb'], 'https://example.com/Helix_0.1.98_amd64.deb');
  assert.equal(resolved.urls['linux-rpm'], 'https://example.com/Helix-0.1.98-1.x86_64.rpm');

  const fallback = resolveReleaseDownloads(null);
  assert.equal(fallback.urls.windows, GITHUB_RELEASES_URL);
  assert.equal(fallback.directFlags.windows, false);
});

test('prerendered /api/ page ships Scalar standalone bundle, exact OpenAPI 3.1 JSON, and SEO metadata', () => {
  const apiHtmlPath = path.join(websiteRoot, 'dist', 'api', 'index.html');
  const distOpenApiPath = path.join(websiteRoot, 'dist', 'openapi.json');
  const sourceOpenApiPath = path.join(websiteRoot, '..', 'docs', 'openapi.json');
  const distScalarPath = path.join(websiteRoot, 'dist', 'vendor', 'scalar-api-reference.js');

  assert.ok(fs.existsSync(apiHtmlPath), 'Missing prerendered website/dist/api/index.html');
  assert.ok(fs.existsSync(distOpenApiPath), 'Missing copied website/dist/openapi.json');
  assert.ok(fs.existsSync(sourceOpenApiPath), 'Missing source docs/openapi.json');
  assert.ok(fs.existsSync(distScalarPath), 'Missing vendored website/dist/vendor/scalar-api-reference.js');
  assert.ok(fs.statSync(distScalarPath).size > 100000, 'Vendored Scalar bundle looks unexpectedly small');

  const sourceBytes = fs.readFileSync(sourceOpenApiPath);
  const distBytes = fs.readFileSync(distOpenApiPath);
  assert.equal(
    sourceBytes.equals(distBytes),
    true,
    'website/dist/openapi.json must match ../docs/openapi.json byte-for-byte'
  );

  const parsedSpec = JSON.parse(distBytes.toString('utf-8'));
  assert.match(String(parsedSpec.openapi || ''), /^3\.1\./, 'OpenAPI spec must be version 3.1.x');

  const apiHtml = fs.readFileSync(apiHtmlPath, 'utf-8');
  assertSearchTrigger(apiHtml, 'api');
  assert.ok(
    apiHtml.includes('rel="canonical" href="https://toolsmith-dev.github.io/helix/api/"'),
    'API page missing canonical link'
  );
  assert.ok(
    apiHtml.includes('href="/helix/openapi.json"'),
    'API page missing Download openapi.json link'
  );
  assert.ok(
    apiHtml.includes('href="/helix/docs/webhooks-and-api/"'),
    'API page must link directly to /helix/docs/webhooks-and-api/'
  );
  assert.ok(
    apiHtml.includes('Webhooks &amp; API Guide'),
    'API page missing Webhooks & API Guide link'
  );
  assert.ok(
    apiHtml.includes('id="helix-scalar-api-reference"'),
    'API page missing Scalar mount host element'
  );
  assert.match(
    apiHtml,
    /<a\b[^>]*href="\/helix\/api\/"[^>]*aria-current="page"[^>]*>API<\/a>/,
    'API page Navbar link should mark API as current page'
  );
  assert.equal(
    apiHtml.includes('data-pagefind-body'),
    false,
    'API page must stay out of the docs Pagefind index'
  );
  assert.equal(
    apiHtml.includes('—'),
    false,
    'API page HTML should not contain em dashes'
  );

  const landingHtml = fs.readFileSync(distHtmlPath, 'utf-8');
  assert.ok(
    landingHtml.includes('href="/helix/api/"'),
    'Landing page Navbar and Footer should link to /helix/api/'
  );
});

test('prerendered Workflows and Webhooks/API docs render cleanly with working /api/ links and no 0-token jargon', () => {
  const workflowsHtmlPath = path.join(websiteRoot, 'dist', 'docs', 'workflows', 'index.html');
  const webhooksHtmlPath = path.join(websiteRoot, 'dist', 'docs', 'webhooks-and-api', 'index.html');

  assert.ok(fs.existsSync(workflowsHtmlPath), 'Missing prerendered docs/workflows/index.html');
  assert.ok(fs.existsSync(webhooksHtmlPath), 'Missing prerendered docs/webhooks-and-api/index.html');

  const workflowsHtml = fs.readFileSync(workflowsHtmlPath, 'utf-8');
  const webhooksHtml = fs.readFileSync(webhooksHtmlPath, 'utf-8');

  // Workflows doc core topics & internal cross-links
  for (const snippet of [
    'helix.workflow/v1',
    '.helix/workflows/',
    'Human Approval Gates',
    'Save as Workflow',
    'Workflow Library',
    'href="/helix/docs/webhooks-and-api/"',
    'href="/helix/api/"',
  ]) {
    assert.ok(workflowsHtml.includes(snippet), `workflows doc missing expected content: ${snippet}`);
  }
  assert.equal(
    workflowsHtml.includes('/helix//api/'),
    false,
    'workflows doc must not emit double slashes in /api/ link'
  );

  // Webhooks & API doc core topics & internal cross-links
  for (const snippet of [
    'POST /api/webhooks/workflows/{slug}',
    'X-Helix-Signature-256',
    'X-Helix-Timestamp',
    'Idempotency-Key',
    'workflow.gate.awaiting',
    'resolve_workflow_gate',
    'href="/helix/docs/workflows/"',
    'href="/helix/api/"',
    'href="/helix/openapi.json"',
  ]) {
    assert.ok(webhooksHtml.includes(snippet), `webhooks-and-api doc missing expected content: ${snippet}`);
  }
  assert.equal(
    webhooksHtml.includes('/helix//api/'),
    false,
    'webhooks-and-api doc must not emit double slashes in /api/ link'
  );

  // Zero "0-token" jargon across new docs & landing content
  for (const relPath of [
    ['content', 'docs', 'workflows.md'],
    ['content', 'docs', 'webhooks-and-api.md'],
    ['content', 'landing.md'],
    ['dist', 'docs', 'workflows', 'index.html'],
    ['dist', 'docs', 'webhooks-and-api', 'index.html'],
    ['dist', 'index.html'],
  ]) {
    const fileText = fs.readFileSync(path.join(websiteRoot, ...relPath), 'utf-8');
    assert.equal(
      /0-token/i.test(fileText),
      false,
      `${relPath.join('/')} must not contain "0-token" jargon`
    );
  }
});

test('prerendered landing page highlights Helix Workflows, Human Approval Gates, and Webhooks & OpenAPI 3.1 API', () => {
  const landingHtml = fs.readFileSync(distHtmlPath, 'utf-8');

  assert.ok(landingHtml.includes('id="workflows"'), 'Landing page missing #workflows section anchor');
  assert.ok(
    landingHtml.includes('Declarative YAML workflows,'),
    'Landing page missing Workflows headline'
  );
  assert.ok(
    landingHtml.includes('Human Approval Gates'),
    'Landing page missing Human Approval Gates highlight'
  );
  assert.ok(
    landingHtml.includes('OpenAPI 3.1'),
    'Landing page missing OpenAPI 3.1 highlight'
  );
  assert.ok(
    landingHtml.includes('href="/helix/docs/workflows/"'),
    'Landing page missing link to /helix/docs/workflows/'
  );
  assert.ok(
    landingHtml.includes('href="/helix/docs/webhooks-and-api/"'),
    'Landing page missing link to /helix/docs/webhooks-and-api/'
  );
  assert.ok(
    landingHtml.includes('href="/helix/api/"'),
    'Landing page missing link to /helix/api/'
  );
});
