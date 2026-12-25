(() => {
  'use strict';
  if (globalThis.__gebPageInitialized) return;
  globalThis.__gebPageInitialized = true;
  const api = globalThis.geb;
  const github = location.hostname === 'github.com';
  const blocks = 'p,h1,h2,h3,h4,h5,h6,li,td,th,dt,dd,figcaption,blockquote,summary';
  const containers = 'div,main,article,section,body';
  const boundaries = blocks + ',' + containers;
  const about = '[itemprop="about"],[data-testid="repository-description"],.BorderGrid-cell .f4,p[class*="SidebarAbout"][class*="description"],[class*="borderGrid__"] p[class*="description__"]';
  const githubProse = '.markdown-body,article.markdown-body,[data-testid="readme-content"],[data-testid="repos-overview-readme"],[data-testid="markdown-body"],[data-testid="issue-body"],[data-testid="comment-body"],[data-testid="discussion-body"],[data-testid="release-body"],#readme,article,.js-comment-body,#wiki-body,' + about;
  const avoid = '[data-geb-owned],.immersive-translate-target-wrapper,.notranslate,[translate="no"],[hidden],[aria-hidden="true"],pre,code,kbd,samp,script,style,noscript,svg,math,nav,button,form,textarea,input,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[data-testid="blob-viewer-code-area"],.blob-code,.react-code-text,.cm-editor,.monaco-editor,.highlight,[data-testid="code-cell"]';
  let observed = new WeakSet();
  const states = new WeakMap();
  const pending = new Set();
  const cleanups = [];
  let active = false, manual = null, epoch = 0, timer, rescanTimer = null, busy = false, lastError = '', pageUrl = location.href, disposed = false;
  let observer;
  const viewport = new IntersectionObserver(entries => {
    if (!active) return;
    for (const item of entries) if (item.isIntersecting) {
      viewport.unobserve(item.target);
      observed.delete(item.target);
      enqueue(item.target);
    }
  }, {rootMargin: '500px 0px'});

  function eligible(el) {
    return el?.isConnected && !el.closest(avoid) && (!github || el.closest(githubProse));
  }
  function source(el,literals=[]) {
    const parts = [];
    const inlineNodes = new Set();
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const n = walker.currentNode, parent = n.parentElement;
      const nearest = parent?.closest(boundaries);
      if (!parent || (nearest!==el && !(el.matches(about) && nearest?.contains(el)))) continue;
      const code=parent.closest('code,kbd,samp');
      if (code && !code.parentElement.closest(avoid)) {
        if(!inlineNodes.has(code)) {
          inlineNodes.add(code);
          literals.push(code.textContent);
          parts.push('〔'+literals.length+'〕');
        }
      } else if (!parent.closest(avoid)) parts.push(n.data);
    }
    return parts.join('').replace(/\s+/g,' ').trim();
  }
  function watch(el) {
    if (!eligible(el)) return;
    if (el.matches(containers) && ![...el.childNodes].some(n=>n.nodeType===3 ? /\S/.test(n.data) :
        n.nodeType===1 && !n.matches(boundaries+','+avoid) && n.textContent.trim())) return;
    if (!observed.has(el)) {
      observed.add(el);
      viewport.observe(el);
    } else if (el.getBoundingClientRect().top < innerHeight + 500 && el.getBoundingClientRect().bottom > -500) enqueue(el);
  }
  function scan(root) {
    if (!active || !root || root.closest?.(avoid)) return;
    if (root.matches?.(boundaries)) watch(root);
    const selector = github ? boundaries + ',' + about : boundaries;
    root.querySelectorAll?.(selector).forEach(watch);
  }
  function enqueue(el) {
    if (!active || !eligible(el)) return;
    pending.add(el);
    if (!busy && !timer) timer = setTimeout(drain, 70);
  }
  function directTranslationCopies(el) {
    return [...(el?.children || [])].filter(n => n?.dataset?.gebOwned === 'translation');
  }
  function clearCopy(el) {
    const state = states.get(el);
    if (state?.copy) state.copy.remove();
    for (const node of directTranslationCopies(el)) node.remove();
    states.delete(el);
  }
  async function drain() {
    timer = null;
    if (busy || !active || disposed) return;
    busy = true;
    const current = epoch, target = api.settings.targetLanguage;
    try {
      while (active && !disposed && epoch === current && pending.size) {
        const items = [], texts = [];
        for (const el of pending) {
          pending.delete(el);
          if (!eligible(el)) continue;
          const literals=[],text = source(el,literals), existing = states.get(el);
          const signature=JSON.stringify([text,literals]);
          if (existing?.signature === signature && existing.target === target && existing.copy?.isConnected) continue;
          const ownedCopies = directTranslationCopies(el);
          const matchedCopy = ownedCopies.find(n => n.dataset?.gebSignature === signature && n.dataset?.gebTarget === target);
          if (matchedCopy) {
            for (const stale of ownedCopies) if (stale !== matchedCopy) stale.remove();
            states.set(el, {signature, target, copy: matchedCopy});
            continue;
          }
          if (existing || ownedCopies.length) clearCopy(el);
          if (!api.needsTranslation(text,target)) continue;
          items.push({el,text,literals,signature});
          texts.push(text);
          if (items.length === 12) break;
        }
        if (!items.length) continue;
        let results;
        try { results = await api.translate(texts, target); }
        catch (error) {
          if (epoch === current) lastError = error.message;
          // Avoid continuously resending paragraphs that failed in this view.
          break;
        }
        if (!active || disposed || current !== epoch) break;
        lastError = '';
        items.forEach(({el,literals,signature}, i) => {
          const latest=[];
          if (!eligible(el) || JSON.stringify([source(el,latest),latest])!==signature) return;
          for (const stale of directTranslationCopies(el)) stale.remove();
          const copy = document.createElement('span');
          copy.dataset.gebOwned = 'translation';
          copy.dataset.gebSignature = signature;
          copy.dataset.gebTarget = target;
          copy.className = github && target === 'zh-CN' ? 'geb-translation geb-github-zh' : 'geb-translation';
          copy.lang = target;
          copy.translate = false;
          copy.textContent = results[i].replace(/[〔【]\s*(\d+)\s*[〕】]/g,(token,index)=>literals[Number(index)-1]??token);
          const childList = [...el.children].find(n => n.matches(boundaries+',ul,ol'));
          el.insertBefore(copy,childList || null);
          states.set(el,{signature,target,copy});
        });
      }
    } finally {
      busy = false;
      if (active && !disposed && pending.size && (!lastError || epoch !== current)) timer = setTimeout(drain, 150);
    }
  }
  function scheduleRescan(delay = 120) {
    if (!active || disposed) return;
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => {
      rescanTimer = null;
      if (active && !disposed && document.body) scan(document.body);
    }, delay);
  }
  function setActive(value, force = false) {
    if (value === active && !force) return;
    active = value;
    epoch++;
    pending.clear();
    lastError = '';
    viewport.disconnect();
    observed = new WeakSet();
    clearTimeout(timer); timer = null;
    clearTimeout(rescanTimer); rescanTimer = null;
    document.querySelectorAll('[data-geb-owned="translation"]').forEach(n => n.remove());
    if (active) scan(document.body);
  }
  function automatic() {
    return github ? api.settings.githubAuto : api.settings.autoSites.includes(location.hostname);
  }
  function sync() { setActive(manual ?? automatic()); }
  function navigation(forceRescan = false) {
    if (disposed) return;
    if (location.href !== pageUrl) {
      pageUrl = location.href;
      manual = null;
      setActive(automatic(), true);
      scheduleRescan(180);
    } else if (forceRescan && active) {
      scheduleRescan(120);
    }
  }
  function changed(records) {
    navigation();
    if (!active) return;
    const scanRoots = new Set(), dirty = new Set();
    for (const record of records) {
      const target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
      if (!target || target.closest(avoid)) continue;
      if (record.type === 'childList' && [...record.addedNodes,...record.removedNodes].every(n=>n.nodeType===1&&n.hasAttribute('data-geb-owned'))) continue;
      const nearest = target.closest(boundaries);
      if (nearest) dirty.add(nearest);
      for (const n of record.addedNodes) if (n.nodeType === 1 && !n.matches(avoid)) scanRoots.add(n);
    }
    for (const root of scanRoots) scan(root);
    for (const el of dirty) watch(el);
  }
  function listen(target, type, handler) {
    if (!target?.addEventListener) return;
    target.addEventListener(type, handler);
    cleanups.push(() => target.removeEventListener?.(type, handler));
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    active = false;
    epoch++;
    pending.clear();
    clearTimeout(timer); timer = null;
    clearTimeout(rescanTimer); rescanTimer = null;
    viewport.disconnect();
    observer?.disconnect?.();
    while (cleanups.length) {
      const fn = cleanups.pop();
      try { fn(); } catch {}
    }
    globalThis.__gebPageInitialized = false;
  }

  const onStorageChanged = (changes, area) => {
    if (area !== 'local') return;
    for (const [key,entry] of Object.entries(changes)) if (key in api.defaults) api.settings[key] = entry.newValue ?? api.defaults[key];
    if ('githubAuto' in changes || 'autoSites' in changes) {manual = null; sync();}
    if ('targetLanguage' in changes && active) setActive(true,true);
  };
  const onRuntimeMessage = (msg, sender, reply) => {
    if (sender.id !== chrome.runtime.id || !['page-state','toggle-page','retry-page'].includes(msg?.type)) return;
    ready.then(() => {
      if (msg.type === 'toggle-page') { manual = !active; setActive(manual); }
      if (msg.type === 'retry-page') { manual = true; setActive(true,true); }
      reply({active,translated:document.querySelectorAll('[data-geb-owned="translation"]').length,error:lastError,host:location.hostname});
    }).catch(error=>reply({error:error.message}));
    return true;
  };
  const ready = chrome.storage.local.get(api.defaults).then(settings => {
    if (disposed) return;
    Object.assign(api.settings,settings);
    observer = new MutationObserver(changed);
    observer.observe(document.documentElement,{subtree:true,childList:true,characterData:true});
    sync();
  });
  api.ready = ready;
  chrome.storage.onChanged.addListener(onStorageChanged);
  cleanups.push(() => chrome.storage.onChanged.removeListener?.(onStorageChanged));
  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  cleanups.push(() => chrome.runtime.onMessage.removeListener?.(onRuntimeMessage));

  const onNav = () => navigation(true);
  const onPageHide = () => {
    clearTimeout(timer); timer = null;
    clearTimeout(rescanTimer); rescanTimer = null;
  };
  for (const type of ['popstate', 'hashchange', 'pageshow']) listen(globalThis, type, onNav);
  listen(globalThis, 'pagehide', onPageHide);
  for (const type of ['turbo:load', 'turbo:render', 'turbo:frame-load', 'soft-nav:end', 'pjax:end']) {
    listen(document, type, onNav);
  }
  if (globalThis.navigation?.addEventListener) {
    listen(globalThis.navigation, 'navigatesuccess', onNav);
  }
  const historyPatchedFlag = Symbol.for('geb.historyPatched');
  if (globalThis.history && !globalThis.history[historyPatchedFlag]) {
    const origPush = globalThis.history.pushState;
    const origReplace = globalThis.history.replaceState;
    if (typeof origPush === 'function' && typeof origReplace === 'function') {
      globalThis.history[historyPatchedFlag] = true;
      globalThis.history.pushState = function (...args) {
        const res = origPush.apply(this, args);
        queueMicrotask(onNav);
        return res;
      };
      globalThis.history.replaceState = function (...args) {
        const res = origReplace.apply(this, args);
        queueMicrotask(onNav);
        return res;
      };
      cleanups.push(() => {
        globalThis.history.pushState = origPush;
        globalThis.history.replaceState = origReplace;
        delete globalThis.history[historyPatchedFlag];
      });
    }
  }

  if (typeof globalThis.__gebPageTestHook === 'function') {
    globalThis.__gebPageTestHook({ githubProse, avoid, eligible, scan, drain, navigation, setActive, dispose });
  }
})();
