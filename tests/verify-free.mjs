import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, lstat, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const freeDir = path.join(repoRoot, 'free');

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (error) {
    console.error(`  FAIL  ${name}: ${error?.stack || error?.message || error}`);
    failed++;
  }
}

async function collectJsFiles(dir, out = []) {
  const skipDirs = new Set(['.git', 'node_modules', 'translation-bundle-local', 'translation-bundle-edge', 'github-translate-free']);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (skipDirs.has(entry.name) || entry.name.startsWith('.free-build-') || entry.name.startsWith('.translation-build-')) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectJsFiles(full, out);
    } else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.mjs'))) {
      out.push(full);
    }
  }
  return out;
}

function createEventTarget() {
  const map = new Map();
  return {
    addEventListener(type, fn) {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      map.get(type)?.delete(fn);
    },
    dispatchEvent(type) {
      for (const fn of [...(map.get(type) || [])]) fn({ type });
    },
    listenerCount(type) {
      return type ? (map.get(type)?.size || 0) : [...map.values()].reduce((n, s) => n + s.size, 0);
    },
  };
}

function makeMockElement(tagName, { attrs = {}, dataset = {}, text = '', children = [], matchesList = [] } = {}) {
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    isConnected: true,
    parentElement: null,
    children: [],
    childNodes: [],
    dataset: { ...dataset },
    attributes: { ...attrs },
    textContent: text,
    className: attrs.class || '',
    lang: '',
    translate: true,
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null; },
    hasAttribute(k) { return Object.hasOwn(this.attributes, k); },
    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter(c => c !== this);
      this.parentElement.childNodes = this.parentElement.childNodes.filter(c => c !== this);
      this.parentElement = null;
      this.isConnected = false;
    },
    appendChild(child) {
      child.parentElement = this;
      child.isConnected = this.isConnected;
      this.children.push(child);
      this.childNodes.push(child);
      return child;
    },
    insertBefore(node, ref) {
      node.parentElement = this;
      node.isConnected = this.isConnected;
      if (ref) {
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, node);
        else this.children.push(node);
        const nIdx = this.childNodes.indexOf(ref);
        if (nIdx >= 0) this.childNodes.splice(nIdx, 0, node);
        else this.childNodes.push(node);
      } else {
        this.children.push(node);
        this.childNodes.push(node);
      }
      return node;
    },
    matches(selector) {
      const parts = selector.split(',').map(s => s.trim()).filter(Boolean);
      return parts.some(part => {
        if (matchesList.includes(part)) return true;
        if (part === this.tagName.toLowerCase()) return true;
        if (part === '[data-geb-owned]') return Boolean(this.dataset.gebOwned);
        if (part === '[data-geb-owned="translation"]') return this.dataset.gebOwned === 'translation';
        const classMatch = part.match(/^\.([A-Za-z0-9_-]+)$/);
        if (classMatch) return (this.className || '').split(/\s+/).includes(classMatch[1]);
        const tagClassMatch = part.match(/^([a-z]+)\.([A-Za-z0-9_-]+)$/);
        if (tagClassMatch) {
          return this.tagName.toLowerCase() === tagClassMatch[1]
            && (this.className || '').split(/\s+/).includes(tagClassMatch[2]);
        }
        const idMatch = part.match(/^#([A-Za-z0-9_-]+)$/);
        if (idMatch) return this.attributes.id === idMatch[1];
        const attrValMatch = part.match(/^\[([a-z-]+)="([^"]+)"\]$/);
        if (attrValMatch) return this.attributes[attrValMatch[1]] === attrValMatch[2];
        return false;
      });
    },
    closest(selector) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(selector) {
      const found = [];
      const walk = node => {
        for (const child of node.children || []) {
          if (child.matches(selector)) found.push(child);
          walk(child);
        }
      };
      walk(this);
      return found;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    getBoundingClientRect() {
      return { top: 0, bottom: 100, left: 0, right: 500, width: 500, height: 100 };
    },
  };
  for (const child of children) el.appendChild(child);
  return el;
}

function makeTextNode(data) {
  return { nodeType: 3, data, parentElement: null };
}

async function runSuite() {
  console.log('=== Suite 1: JS / MJS Syntax Check ===');
  const jsFiles = (await collectJsFiles(repoRoot)).sort();
  assert.ok(jsFiles.length >= 20, `Expected >=20 js/mjs files, found ${jsFiles.length}`);
  await check(`node --check passes on all ${jsFiles.length} .js/.mjs files`, async () => {
    for (const file of jsFiles) {
      await execFileAsync(process.execPath, ['--check', file]);
    }
  });

  console.log('\n=== Suite 2: MV3 Manifest & Dependencies ===');
  await check('free/manifest.json is valid MV3 v1.1.0 with all referenced files present', async () => {
    const manifest = JSON.parse(await readFile(path.join(freeDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.version, '1.1.0');
    assert.match(manifest.version_name, /1\.1\.0/);
    assert.ok(typeof manifest.key === 'string' && manifest.key.length > 50);
    assert.ok(manifest.host_permissions.includes('https://edge.microsoft.com/*'));
    assert.ok(manifest.host_permissions.includes('https://translate.googleapis.com/*'));

    const refs = new Set([
      manifest.background?.service_worker,
      manifest.action?.default_popup,
      manifest.side_panel?.default_path,
      ...Object.values(manifest.icons || {}),
      ...Object.values(manifest.action?.default_icon || {}),
      ...(manifest.content_scripts || []).flatMap(cs => [...(cs.js || []), ...(cs.css || [])]),
    ].filter(Boolean));

    const bgSrc = await readFile(path.join(freeDir, manifest.background.service_worker), 'utf8');
    for (const m of bgSrc.matchAll(/importScripts\(([^)]+)\)/g)) {
      for (const s of m[1].matchAll(/['"]([^'"]+)['"]/g)) refs.add(s[1]);
    }

    for (const rel of refs) {
      await access(path.join(freeDir, rel));
    }
  });

  await check('free-dependencies.json valid and free/github/dictionary.js SHA-256 matches lock', async () => {
    const lock = JSON.parse(await readFile(path.join(repoRoot, 'free-dependencies.json'), 'utf8'));
    assert.ok(lock.dictionary?.sha256);
    assert.ok(Array.isArray(lock.packages) && lock.packages.length >= 4);
    const dictBytes = await readFile(path.join(freeDir, 'github/dictionary.js'));
    const sha = createHash('sha256').update(dictBytes).digest('hex');
    assert.equal(sha, lock.dictionary.sha256);
  });

  console.log('\n=== Suite 3: Page & Localize SPA / Anti-Duplication Tests ===');
  const pageCode = await readFile(path.join(freeDir, 'page.js'), 'utf8');
  const localizeCode = await readFile(path.join(freeDir, 'github/localize.js'), 'utf8');

  await check('free/page.js selector coverage, anti-duplication, SPA switch & listener cleanup', async () => {
    const winTarget = createEventTarget();
    const docTarget = createEventTarget();
    const navTarget = createEventTarget();
    let hook;
    let translateCalls = 0;

    const body = makeMockElement('body');
    const readmeHost = makeMockElement('div', { attrs: { 'data-testid': 'readme-content' } });
    const para = makeMockElement('p');
    const textNode = makeTextNode('Hello world from modern GitHub README');
    para.childNodes.push(textNode);
    textNode.parentElement = para;
    readmeHost.appendChild(para);
    body.appendChild(readmeHost);

    const issueBody = makeMockElement('div', { attrs: { 'data-testid': 'issue-body' } });
    const issuePara = makeMockElement('p');
    issueBody.appendChild(issuePara);
    body.appendChild(issueBody);

    const commentBody = makeMockElement('div', { attrs: { 'data-testid': 'comment-body' } });
    const commentPara = makeMockElement('p');
    commentBody.appendChild(commentPara);
    body.appendChild(commentBody);

    const releaseBody = makeMockElement('div', { attrs: { 'data-testid': 'release-body' } });
    const releasePara = makeMockElement('p');
    releaseBody.appendChild(releasePara);
    body.appendChild(releaseBody);

    const mdArticle = makeMockElement('article', { attrs: { class: 'markdown-body' } });
    const mdPara = makeMockElement('p');
    mdArticle.appendChild(mdPara);
    body.appendChild(mdArticle);

    const codeArea = makeMockElement('div', { attrs: { 'data-testid': 'blob-viewer-code-area' } });
    const codePara = makeMockElement('p');
    codeArea.appendChild(codePara);
    body.appendChild(codeArea);

    const preEl = makeMockElement('pre');
    const preCode = makeMockElement('code');
    preEl.appendChild(preCode);
    readmeHost.appendChild(preEl);

    const locationObj = { href: 'https://github.com/example/repo', hostname: 'github.com' };
    const origPush = function (state, title, url) { if (url) locationObj.href = url; };
    const origReplace = function (state, title, url) { if (url) locationObj.href = url; };
    const historyObj = { pushState: origPush, replaceState: origReplace };
    const storageListeners = new Set();
    const msgListeners = new Set();

    const docObj = {
      documentElement: body,
      body,
      addEventListener: docTarget.addEventListener.bind(docTarget),
      removeEventListener: docTarget.removeEventListener.bind(docTarget),
      createElement: tag => makeMockElement(tag),
      createTreeWalker(root) {
        const nodes = [];
        const walk = n => {
          for (const c of n.childNodes || []) {
            if (c.nodeType === 3) nodes.push(c);
            else walk(c);
          }
        };
        walk(root);
        let idx = -1;
        return {
          currentNode: null,
          nextNode() {
            idx++;
            if (idx >= nodes.length) return false;
            this.currentNode = nodes[idx];
            return true;
          },
        };
      },
      querySelectorAll: body.querySelectorAll.bind(body),
    };

    const ioTargets = [];
    const sandbox = {
      console,
      URL,
      Set,
      Map,
      WeakSet,
      WeakMap,
      Symbol,
      JSON,
      setTimeout,
      clearTimeout,
      queueMicrotask,
      innerHeight: 900,
      NodeFilter: { SHOW_TEXT: 4 },
      location: locationObj,
      history: historyObj,
      document: docObj,
      navigation: navTarget,
      IntersectionObserver: class {
        constructor(cb) { this.cb = cb; }
        observe(el) {
          ioTargets.push(el);
          this.cb([{ isIntersecting: true, target: el }]);
        }
        unobserve() {}
        disconnect() {}
      },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      chrome: {
        runtime: {
          id: 'test-ext',
          onMessage: {
            addListener: fn => msgListeners.add(fn),
            removeListener: fn => msgListeners.delete(fn),
          },
        },
        storage: {
          local: { get: async defaults => ({ ...defaults }) },
          onChanged: {
            addListener: fn => storageListeners.add(fn),
            removeListener: fn => storageListeners.delete(fn),
          },
        },
      },
      geb: {
        defaults: { githubAuto: true, autoSites: [], targetLanguage: 'zh-CN' },
        settings: { githubAuto: true, autoSites: [], targetLanguage: 'zh-CN' },
        needsTranslation: text => /[a-z]{2}/i.test(text),
        translate: async texts => {
          translateCalls++;
          return texts.map(t => `译:${t}`);
        },
      },
      addEventListener: winTarget.addEventListener.bind(winTarget),
      removeEventListener: winTarget.removeEventListener.bind(winTarget),
      __gebPageTestHook: api => { hook = api; },
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(pageCode, sandbox, { filename: 'free/page.js' });
    await sandbox.geb.ready;

    // Wait for initial drain
    await new Promise(resolve => setTimeout(resolve, 120));

    assert.equal(Boolean(hook.eligible(para)), true);
    assert.equal(Boolean(hook.eligible(mdPara)), true);
    assert.equal(Boolean(hook.eligible(issuePara)), true);
    assert.equal(Boolean(hook.eligible(commentPara)), true);
    assert.equal(Boolean(hook.eligible(releasePara)), true);
    assert.equal(Boolean(hook.eligible(codePara)), false);
    assert.equal(Boolean(hook.eligible(preCode)), false);

    // Anti-duplication check: re-scan & fire turbo:render / soft-nav:end on same URL
    let copies = para.children.filter(c => c.dataset.gebOwned === 'translation');
    assert.equal(copies.length, 1);
    assert.equal(copies[0].textContent, '译:Hello world from modern GitHub README');
    const callsBefore = translateCalls;

    docTarget.dispatchEvent('turbo:render');
    docTarget.dispatchEvent('soft-nav:end');
    hook.scan(readmeHost);
    await new Promise(resolve => setTimeout(resolve, 260));
    copies = para.children.filter(c => c.dataset.gebOwned === 'translation');
    assert.equal(copies.length, 1, 'Expected exactly 1 translation copy after repeated scans');
    assert.equal(translateCalls, callsBefore, 'Expected no redundant translation requests for identical signature');

    // Simulate SPA tab switch via history.pushState -> Issues tab
    historyObj.pushState({}, '', 'https://github.com/example/repo/issues');
    await new Promise(resolve => setTimeout(resolve, 260));
    assert.equal(para.children.filter(c => c.dataset.gebOwned === 'translation').length, 1, 'Re-translates visible content after URL change');

    // Verify dispose removes all listeners and restores history methods
    assert.ok(winTarget.listenerCount() > 0);
    assert.ok(docTarget.listenerCount() >= 5);
    assert.equal(navTarget.listenerCount('navigatesuccess'), 1);
    hook.dispose();
    assert.equal(winTarget.listenerCount(), 0);
    assert.equal(docTarget.listenerCount(), 0);
    assert.equal(navTarget.listenerCount(), 0);
    assert.equal(storageListeners.size, 0);
    assert.equal(msgListeners.size, 0);
    assert.equal(historyObj.pushState, origPush);
    assert.equal(historyObj.replaceState, origReplace);
  });

  await check('free/github/localize.js protects modern README/issue containers and binds SPA listeners', async () => {
    const winTarget = createEventTarget();
    const docTarget = createEventTarget();
    const navTarget = createEventTarget();
    let hook;
    const sandbox = {
      console,
      URLSearchParams,
      WeakMap,
      Set,
      Map,
      setTimeout,
      clearTimeout,
      location: { hostname: 'github.com', pathname: '/example/repo', search: '' },
      I18N: {
        'zh-CN': { public: { static: {}, regexp: [] } },
        conf: {
          rePagePathOrg: /^\/orgs\/([^/]+)/,
          rePagePath: /^\/(explore)/,
          rePagePathRepo: /^\/[^/]+\/[^/]+\/([^/]+)/,
          ignoreSelectorPage: { '*': [] },
          maxTextNodeLengthPage: {},
          reactGlobalNavLabels: {},
        },
      },
      Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
      NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
      MutationObserver: class { observe() {} disconnect() {} },
      window: winTarget,
      document: {
        body: null,
        documentElement: null,
        title: '',
        addEventListener: docTarget.addEventListener.bind(docTarget),
        removeEventListener: docTarget.removeEventListener.bind(docTarget),
        querySelector: () => null,
      },
      navigation: navTarget,
      chrome: {
        storage: {
          local: { get: async () => ({ localizeGithub: false }) },
          onChanged: { addListener() {} },
        },
      },
      __gebLocalizeTestHook: api => { hook = api; },
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(localizeCode, sandbox, { filename: 'free/github/localize.js' });
    assert.ok(hook.protectedRegions.includes('[data-testid="readme-content"]'));
    assert.ok(hook.protectedRegions.includes('[data-testid="issue-body"]'));
    assert.ok(hook.protectedRegions.includes('[data-testid="release-body"]'));
    assert.equal(docTarget.listenerCount('soft-nav:end'), 1);
    assert.equal(docTarget.listenerCount('turbo:frame-load'), 1);
    assert.equal(navTarget.listenerCount('navigatesuccess'), 1);
  });

  console.log('\n=== Suite 4: Worker Translation Timeout, Retry & Fallback Tests ===');
  const workerCode = await readFile(path.join(freeDir, 'worker.js'), 'utf8');

  function loadWorker(fetchImpl, cfg = { timeoutMs: 80, retryDelayMs: 5, maxRetries: 1 }) {
    let hook;
    let msgHandler;
    let errorLogs = 0;
    const sandbox = {
      console: {
        log() {},
        warn() {},
        error() { errorLogs++; },
      },
      URL,
      URLSearchParams,
      Intl,
      Map,
      Set,
      Promise,
      Date,
      Math,
      JSON,
      AbortController,
      setTimeout,
      clearTimeout,
      fetch: fetchImpl,
      __gebWorkerConfig: cfg,
      __gebWorkerTestHook: api => { hook = api; },
      chrome: {
        runtime: {
          id: 'test-ext',
          onMessage: { addListener: fn => { msgHandler = fn; } },
        },
      },
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(workerCode, sandbox, { filename: 'free/worker.js' });
    return {
      hook,
      getErrorLogs: () => errorLogs,
      send: message => new Promise(resolve => {
        msgHandler(message, { id: 'test-ext' }, resolve);
      }),
    };
  }

  await check('worker Edge success + cache hit avoids duplicate fetch', async () => {
    let calls = 0;
    const w = loadWorker(async url => {
      calls++;
      assert.match(String(url), /edge\.microsoft\.com/);
      return { ok: true, json: async () => [{ translations: [{ text: '你好' }] }] };
    });
    const r1 = await w.send({ type: 'translate', texts: ['Hello'], target: 'zh-CN' });
    const r2 = await w.send({ type: 'translate', texts: ['Hello'], target: 'zh-CN' });
    assert.deepEqual(r1.translations, ['你好']);
    assert.deepEqual(r2.translations, ['你好']);
    assert.equal(calls, 1);
    assert.equal(w.getErrorLogs(), 0);
  });

  await check('worker AbortController timeout triggers 1 retry then falls over to Google /translate_a/t', async () => {
    const hits = [];
    let abortedCount = 0;
    const w = loadWorker(async (url, opts) => {
      const u = String(url);
      hits.push(u);
      if (u.includes('edge.microsoft.com')) {
        return new Promise((resolve, reject) => {
          opts.signal.addEventListener('abort', () => {
            abortedCount++;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      if (u.includes('/translate_a/t')) {
        return { ok: true, json: async () => [['世界', 'en']] };
      }
      throw new Error('Unexpected URL: ' + u);
    });

    const r = await w.send({ type: 'translate', texts: ['World'], target: 'zh-CN' });
    assert.deepEqual(r.translations, ['世界']);
    assert.equal(abortedCount, 2, 'Edge should abort on initial try and 1 retry');
    assert.equal(hits.filter(u => u.includes('edge.microsoft.com')).length, 2);
    assert.equal(hits.filter(u => u.includes('/translate_a/t')).length, 1);
    assert.equal(w.getErrorLogs(), 0);
  });

  await check('worker falls back to Google /translate_a/single when Edge 500 & Google /t 429', async () => {
    const hits = [];
    const w = loadWorker(async url => {
      const u = String(url);
      hits.push(u);
      if (u.includes('edge.microsoft.com')) return { ok: false, status: 500, json: async () => ({}) };
      if (u.includes('/translate_a/t')) return { ok: false, status: 429, json: async () => ({}) };
      if (u.includes('/translate_a/single')) {
        return { ok: true, json: async () => [[['你好', 'Hello'], ['世界', ' world']]] };
      }
      throw new Error('Unexpected URL: ' + u);
    });

    const r = await w.send({ type: 'translate', texts: ['Hello world'], target: 'zh-CN' });
    assert.deepEqual(r.translations, ['你好世界']);
    assert.equal(hits.filter(u => u.includes('edge.microsoft.com')).length, 2);
    assert.equal(hits.filter(u => u.includes('/translate_a/t')).length, 1, '429 must skip retry and fail over immediately');
    assert.equal(hits.filter(u => u.includes('/translate_a/single')).length, 1);
    assert.equal(w.getErrorLogs(), 0);
  });

  await check('worker degrades gracefully with zero console.error when all providers fail', async () => {
    const w = loadWorker(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    const r = await w.send({ type: 'translate', texts: ['Fail test'], target: 'zh-CN' });
    assert.match(r.error, /暂时不可用/);
    assert.equal(w.getErrorLogs(), 0);
  });

  console.log('\n=== Suite 5: End-to-End build-free.mjs & ZIP Integrity ===');
  await check('build-free.mjs produces clean MV3 v1.1.0 ZIP with required files and zero junk', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'github-ext-verify-'));
    const outDir = path.join(tmpRoot, 'ext-out');
    const zipFile = path.join(tmpRoot, 'github-translate-free-1.1.0.zip');
    try {
      await execFileAsync(process.execPath, [
        path.join(repoRoot, 'build-free.mjs'),
        '--out', outDir,
        '--zip', zipFile,
      ], { cwd: repoRoot, maxBuffer: 10 * 1024 * 1024 });

      const stat = await lstat(zipFile);
      assert.ok(stat.size > 1_000_000, `Expected zip > 1MB, got ${stat.size}`);

      const require = createRequire(import.meta.url);
      const JSZip = require(path.join(outDir, 'vendor/jszip.min.js'));
      const zip = await JSZip.loadAsync(await readFile(zipFile));
      const names = Object.keys(zip.files);

      const required = [
        'manifest.json', 'background.js', 'worker.js', 'controls-worker.js',
        'common.js', 'page.js', 'page.css', 'interactions.js', 'captions.js',
        'panel.html', 'panel.js', 'side-panel.html',
        'github/localize.js', 'github/dictionary.js',
        'icons/16.png', 'icons/32.png', 'icons/48.png', 'icons/128.png',
        'vendor/jszip.min.js', 'vendor/pdfjs/pdf.min.mjs',
        'image/vendor/tesseract.min.js', 'image/vendor/eng.traineddata.gz', 'image/vendor/chi_sim.traineddata.gz',
      ];
      for (const req of required) {
        assert.ok(names.includes(req), `Missing required zip entry: ${req}`);
      }

      const forbiddenPatterns = [/(^|\/)\.git(\/|$)/, /\.DS_Store$/, /Thumbs\.db$/i, /(^|\/)tests(\/|$)/, /(^|\/)node_modules(\/|$)/, /\.free-build-/, /\.map$/];
      for (const name of names) {
        for (const pat of forbiddenPatterns) {
          assert.ok(!pat.test(name), `Forbidden entry found in zip: ${name}`);
        }
      }

      const packedManifest = JSON.parse(await zip.file('manifest.json').async('string'));
      assert.equal(packedManifest.manifest_version, 3);
      assert.equal(packedManifest.version, '1.1.0');
    } finally {
      await rm(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  console.log(`\nResult: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

runSuite().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
