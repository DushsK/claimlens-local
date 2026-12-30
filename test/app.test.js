const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const ClaimLensEngine = require('../engine.js');

// Run the actual page script with minimal DOM and storage stand-ins. The engine
// is real; no browser dependency or external network is required by npm test.
function loadApp({ writeFails = false, readFails = false, initialTheme = null, prefersDark = false, initialHash = '' } = {}) {
  const elements = new Map();
  const storage = new Map();
  if (initialTheme !== null) storage.set('claimlens-local-theme', initialTheme);
  const copied = [];
  let mediaListener = null;
  let hashListener = null;
  const location = { hash: initialHash };
  const historyEntries = [initialHash];
  const history = {
    pushState(_state, _title, url) {
      location.hash = url;
      historyEntries.push(url);
    },
    replaceState(_state, _title, url) {
      location.hash = url;
      historyEntries[historyEntries.length - 1] = url;
    }
  };
  function element(selector) {
    if (!elements.has(selector)) {
      const classes = new Set();
      elements.set(selector, {
        id: selector.slice(1), value: '', innerHTML: '', textContent: '', style: {}, listeners: {},
        classList: {
          add: name => classes.add(name), remove: name => classes.delete(name),
          contains: name => classes.has(name),
          toggle(name, force = !classes.has(name)) {
            if (force) classes.add(name); else classes.delete(name);
            return force;
          }
        },
        addEventListener(name, handler) { this.listeners[name] = handler; },
        querySelector: () => null,
        focus() { document.activeElement = this; },
        scrollIntoView() {}
      });
    }
    return elements.get(selector);
  }
  const document = {
    querySelector: element, getElementById: id => element('#' + id),
    querySelectorAll: selector => selector === '.view' ? ['#home', '#report', '#history', '#about'].map(element) : [],
    body: element('body')
  };
  element('#home').classList.add('active-view');
  const localStorage = {
    getItem(key) { if (readFails) throw new Error('Storage disabled'); return storage.get(key) ?? null; },
    setItem(key, value) { if (writeFails) throw new Error('QuotaExceededError'); storage.set(key, value); }
  };
  const context = vm.createContext({
    ClaimLensEngine, document, localStorage, location,
    history,
    window: {
      scrollTo() {},
      addEventListener(name, handler) { if (name === 'hashchange') hashListener = handler; },
      matchMedia: () => ({
        matches: prefersDark,
        addEventListener(name, handler) { if (name === 'change') mediaListener = handler; }
      })
    },
    navigator: { clipboard: { async writeText(value) { copied.push(value); } } },
    FormData: class { constructor(form) { return form.fields; } },
    clearTimeout() {}, setTimeout() {}, structuredClone, URL
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8'), context);
  return {
    element, document, storage, copied, location, historyEntries,
    evaluate: script => vm.runInContext(script, context),
    triggerColorSchemeChange: matches => mediaListener?.({ matches }),
    navigateToHash(hash) {
      location.hash = hash;
      hashListener?.();
    }
  };
}

const example = 'The imaginary library opened a new reading room.';

function submitSource(app, fields = { title: 'Sample source', url: '', relationship: 'supports', excerpt: '' }) {
  app.element('#claimsList').listeners.submit({
    preventDefault() {},
    target: {
      fields: Object.entries(fields),
      closest: () => ({ dataset: { claim: '0' } })
    }
  });
}

for (const readFails of [false, true]) {
  test(`report opens, edits and copies when storage ${readFails ? 'is disabled' : 'is full'}`, async () => {
    const app = loadApp({ writeFails: true, readFails });
    app.element('#claimInput').value = example;
    app.element('#analyzeBtn').listeners.click();
    assert.equal(app.element('#report').classList.contains('active-view'), true);
    assert.match(app.element('#claimsList').innerHTML, /reading room/);
    assert.match(app.element('#toast').textContent, /not saved/i);

    submitSource(app);
    assert.match(app.element('#claimsList').innerHTML, /Sample source/);
    assert.match(app.element('#toast').textContent, /not saved/i);
    await app.element('#copyBtn').listeners.click();
    assert.match(app.copied[0], /Sample source/);
    assert.equal(app.storage.size, 0);

    assert.doesNotThrow(() => app.element('#themeBtn').listeners.click());
    assert.equal(app.document.body.classList.contains('dark'), true);
    assert.doesNotThrow(() => app.element('#themeBtn').listeners.click());
    assert.equal(app.document.body.classList.contains('dark'), false);
  });
}

test('healthy storage still saves new reports, edits and theme preference', () => {
  const app = loadApp();
  app.element('#claimInput').value = example;
  app.element('#analyzeBtn').listeners.click();
  const key = 'claimlens-local-history';
  assert.equal(JSON.parse(app.storage.get(key)).length, 1);
  submitSource(app);
  assert.equal(app.element('#toast').textContent, 'Source added');
  const saved = JSON.parse(app.storage.get(key));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].claims[0].evidence[0].title, 'Sample source');
  app.element('#themeBtn').listeners.click();
  assert.equal(app.storage.get('claimlens-local-theme'), 'dark');
});

for (const writeFails of [false, true]) {
  test(`claim actions restore focus when saving ${writeFails ? 'fails' : 'succeeds'}`, () => {
    const app = loadApp({ writeFails });
    app.element('#claimInput').value = example;
    app.element('#analyzeBtn').listeners.click();
    submitSource(app);

    function click(action, selector, message) {
      const button = { dataset: { action, source: '0' }, closest: () => ({ dataset: { claim: '0' } }) };
      app.document.activeElement = button;
      app.element('#toast').textContent = '';
      app.element('#claimsList').listeners.click({ target: { closest: () => button } });
      assert.equal(app.document.activeElement, app.element(selector));
      if (writeFails) assert.match(app.element('#toast').textContent, /not saved/i);
      else assert.equal(app.element('#toast').textContent, message);
    }

    click('remove-source', '[data-claim="0"] summary', 'Source removed');
    click('toggle-opinion', '[data-claim="0"] [data-action="toggle-opinion"]', '');
    click('remove-claim', '#claimsList .empty', 'Claim removed');
    assert.equal(app.document.activeElement.tabIndex, -1);
  });
}

test('follows prefers-color-scheme when no theme is saved, including when storage fails', () => {
  for (const readFails of [false, true]) {
    const darkApp = loadApp({ readFails, prefersDark: true });
    assert.equal(darkApp.document.body.classList.contains('dark'), true);

    const lightApp = loadApp({ readFails, prefersDark: false });
    assert.equal(lightApp.document.body.classList.contains('dark'), false);

    lightApp.triggerColorSchemeChange(true);
    assert.equal(lightApp.document.body.classList.contains('dark'), true);

    lightApp.element('#themeBtn').listeners.click();
    assert.equal(lightApp.document.body.classList.contains('dark'), false);
    lightApp.triggerColorSchemeChange(true);
    assert.equal(lightApp.document.body.classList.contains('dark'), false);
  }
});

test('saved theme choice always overrides prefers-color-scheme', () => {
  const lightSaved = loadApp({ initialTheme: 'light', prefersDark: true });
  assert.equal(lightSaved.document.body.classList.contains('dark'), false);

  const darkSaved = loadApp({ initialTheme: 'dark', prefersDark: false });
  assert.equal(darkSaved.document.body.classList.contains('dark'), true);
});

test('opening a report adds one history entry and hashchange opens the right page', () => {
  const app = loadApp();
  app.element('#claimInput').value = example;
  app.element('#analyzeBtn').listeners.click();
  assert.equal(app.historyEntries.length, 2);
  assert.match(app.historyEntries[1], /^#report=/);
  const reportHash = app.location.hash;

  app.navigateToHash('#about');
  assert.equal(app.element('#about').classList.contains('active-view'), true);
  assert.equal(app.historyEntries.length, 2);

  app.navigateToHash('#history');
  assert.equal(app.element('#history').classList.contains('active-view'), true);

  app.navigateToHash(reportHash);
  assert.equal(app.element('#report').classList.contains('active-view'), true);

  app.navigateToHash('');
  assert.equal(app.element('#home').classList.contains('active-view'), true);
});

test('missing report hash falls back to home and shows a clear message', () => {
  const app = loadApp({ initialHash: '#report=does-not-exist' });
  assert.equal(app.element('#home').classList.contains('active-view'), true);
  assert.equal(app.location.hash, '#home');
  assert.match(app.element('#toast').textContent, /no longer available/i);
});



test('a claim offers image export and a description limited to the first three source names', async () => {
  const app = loadApp();
  app.element('#claimInput').value = example;
  app.element('#analyzeBtn').listeners.click();
  for (const [title, relationship] of [
    ['Sample A', 'supports'], ['Sample B', 'context'], ['Sample C', 'outdated'],
    ['Sample D', 'contradicts']
  ]) {
    submitSource(app, { title, relationship, url: '', excerpt: '' });
  }
  const html = app.element('#claimsList').innerHTML;
  assert.match(html, /data-action="save-image">Save image<\/button>/);
  const description = html.match(/<textarea[^>]*id="image-description-0"[^>]*>([\s\S]*?)<\/textarea>/)?.[1];
  assert.ok(description);
  assert.match(description, /imaginary library opened a new reading room/);
  assert.match(description, /Sources disagree/);
  for (const title of ['Sample A', 'Sample B', 'Sample C']) assert.match(description, new RegExp(title));
  assert.doesNotMatch(description, /Sample D/);
  assert.match(description, /Each status comes from the sources the reader added\. It is not a verdict\./);
  assert.doesNotMatch(description, /EXAMPLE REPORT/);

  const button = { dataset: { action: 'copy-image-description' }, closest: () => ({ dataset: { claim: '0' } }) };
  await app.element('#claimsList').listeners.click({ target: { closest: () => button } });
  assert.match(app.copied[0], /Each status comes from the sources the reader added/);
  assert.doesNotMatch(app.copied[0], /Sample D/);
});

test('example image descriptions mark the report as an example', () => {
  const app = loadApp();
  app.element('#claimInput').value = app.evaluate('DEMO_TEXT');
  app.element('#analyzeBtn').listeners.click();
  const html = app.element('#claimsList').innerHTML;
  const description = html.match(/<textarea[^>]*id="image-description-0"[^>]*>([\s\S]*?)<\/textarea>/)?.[1];
  assert.ok(description);
  assert.match(description, /EXAMPLE REPORT/);
  assert.match(description, /Each status comes from the sources the reader added\. It is not a verdict\./);
});

test('long words wrap without losing characters', () => {
  const app = loadApp();
  const word = 'abcdefghijklmno'.repeat(4);
  const lines = Array.from(app.evaluate(`wrapImageText({ measureText: text => ({ width: [...text].length * 10 }) }, ${JSON.stringify(word)}, 100)`));
  assert.equal(lines.join(''), word);
  assert.ok(lines.every(line => [...line].length <= 10));
  assert.ok(lines.length > 1);
});

test('image description identifies automatic opinions without attributing them to sources', () => {
  const app = loadApp();
  app.element('#claimInput').value = 'I think this imaginary reading room is beautiful.';
  app.element('#analyzeBtn').listeners.click();
  assert.equal(app.evaluate('current.claims[0].opinion'), true);
  const description = app.evaluate('imageDescription(current.claims[0], current.isDemo)');
  assert.match(description, /Status: Opinion \(not counted as a claim\)/);
  assert.doesNotMatch(description, /Status from reader-added sources: Opinion/);
  assert.match(description, /Source names: none added\./);
  assert.match(description, /Each status comes from the sources the reader added\. It is not a verdict\./);
});

test('manually marked opinions preserve sources without attributing opinion status to them', () => {
  const app = loadApp();
  app.element('#claimInput').value = example;
  app.element('#analyzeBtn').listeners.click();
  submitSource(app);
  const button = { dataset: { action: 'toggle-opinion' }, closest: () => ({ dataset: { claim: '0' } }) };
  function toggleOpinion() {
    app.element('#claimsList').listeners.click({ target: { closest: () => button } });
  }
  const description = () => app.evaluate('imageDescription(current.claims[0], current.isDemo)');
  assert.match(description(), /Status from reader-added sources: Supported/);
  toggleOpinion();
  assert.match(description(), /Status: Opinion \(not counted as a claim\)/);
  assert.doesNotMatch(description(), /Status from reader-added sources: Opinion/);
  assert.match(description(), /Sample source/);
  toggleOpinion();
  assert.match(description(), /Status from reader-added sources: Supported/);
});
