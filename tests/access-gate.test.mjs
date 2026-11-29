import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { matchesPassword, isUnlocked, rememberUnlock, unlockPage, loadStartupScripts } from '../app/access-gate.mjs';

const storage = () => {
  const values = new Map();
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
};
function scope(sessionStorage = storage()) {
  const value = { sessionStorage };
  value.parent = value;
  return value;
}
function page(scripts = []) {
  const loaded = [], nodes = new Map();
  for (const id of ['access-gate', 'access-form', 'access-password', 'access-submit', 'access-error']) {
    nodes.set(id, {
      value: '', textContent: '', hidden: false, disabled: false, attributes: new Map(), listeners: new Map(),
      focus() {}, select() {},
      setAttribute(name, value) { this.attributes.set(name, value); },
      removeAttribute(name) { this.attributes.delete(name); },
      addEventListener(name, listener) { this.listeners.set(name, listener); },
      removeEventListener(name) { this.listeners.delete(name); },
      submit() { return this.listeners.get('submit')?.({ preventDefault() {} }); },
    });
  }
  const body = { locked: true, removeAttribute(name) { assert.equal(name, 'data-access-locked'); this.locked = false; } };
  const document = {
    body, getElementById: id => nodes.get(id), createElement: () => ({}),
    querySelectorAll: () => scripts.map(({ src, type, text }) => ({
      dataset: { src, type }, textContent: text,
      replaceWith(script) {
        loaded.push({ src: script.src, type: script.type, text: script.textContent });
        if (script.src) queueMicrotask(() => script.onload());
      },
    })),
  };
  return { document, loaded, nodes, body };
}

test('password hashing is exact and rejects malformed input without unlocking', async () => {
  const fixture = 'a public test password';
  const hash = createHash('sha256').update(fixture).digest('hex');
  assert.equal(await matchesPassword(fixture, hash, webcrypto.subtle), true);
  for (const value of [fixture.toUpperCase(), fixture + ' ', fixture + '\0', '', null, 123, 'x'.repeat(129)]) {
    assert.equal(await matchesPassword(value, hash, webcrypto.subtle), false);
  }
  await assert.rejects(matchesPassword(fixture, hash, null), /unavailable/);
  await assert.rejects(matchesPassword(fixture, hash, { digest: async () => { throw new Error('crypto failed'); } }), /crypto failed/);
});

test('session unlock is shared within a tab and storage failure still allows its iframe', () => {
  const session = storage(), first = scope(session);
  assert.equal(isUnlocked(first), false);
  rememberUnlock(first);
  assert.equal(isUnlocked(scope(session)), true);
  assert.equal(isUnlocked(scope()), false);
  const blocked = scope();
  Object.defineProperty(blocked, 'sessionStorage', { get() { throw new Error('storage blocked'); } });
  rememberUnlock(blocked);
  assert.equal(isUnlocked(blocked), true);
  const child = { parent: blocked };
  Object.defineProperty(child, 'sessionStorage', { get() { throw new Error('storage blocked'); } });
  assert.equal(isUnlocked(child), true);
  const crossOrigin = scope();
  crossOrigin.parent = new Proxy({}, { get() { throw new Error('cross-origin parent'); } });
  assert.equal(isUnlocked(crossOrigin), false);
});

test('startup waits for a successful check, coalesces submissions and preserves script order and URLs', async () => {
  const view = page([
    { text: 'window.coi = { quiet: true };' },
    { src: 'vendor/coi-serviceworker.js' },
    { src: 'main.mjs?v=net8', type: 'module' },
    { src: 'browser-app.mjs?v=net8', type: 'module' },
  ]);
  const target = scope();
  let accept, checks = 0;
  const accepted = new Promise(resolve => { accept = resolve; });
  const boot = unlockPage({ document: view.document, scope: target, verify: value => {
    checks++;
    return value === 'fixture' ? accepted : false;
  } }).then(() => loadStartupScripts(view.document));
  const form = view.nodes.get('access-form'), input = view.nodes.get('access-password');
  assert.deepEqual(view.loaded, []);
  input.value = 'wrong';
  await form.submit();
  assert.equal(view.body.locked, true);
  assert.match(view.nodes.get('access-error').textContent, /Incorrect password/);
  assert.deepEqual(view.loaded, []);
  input.value = 'fixture';
  const checking = form.submit();
  await form.submit();
  assert.equal(checks, 2);
  assert.equal(view.nodes.get('access-submit').disabled, true);
  assert.deepEqual(view.loaded, []);
  accept(true);
  await checking;
  await boot;
  assert.equal(view.body.locked, false);
  assert.equal(input.value, '');
  assert.equal(isUnlocked(target), true);
  assert.deepEqual(view.loaded, [
    { src: undefined, type: undefined, text: 'window.coi = { quiet: true };' },
    { src: 'vendor/coi-serviceworker.js', type: undefined, text: undefined },
    { src: 'main.mjs?v=net8', type: 'module', text: undefined },
    { src: 'browser-app.mjs?v=net8', type: 'module', text: undefined },
  ]);
});

test('an unavailable password check keeps the page locked and permits retry', async () => {
  const view = page(), target = scope();
  let fail = true;
  const unlock = unlockPage({ document: view.document, scope: target, verify: async () => {
    if (fail) throw new Error('unavailable');
    return true;
  } });
  const form = view.nodes.get('access-form');
  await form.submit();
  assert.equal(view.body.locked, true);
  assert.equal(isUnlocked(target), false);
  assert.match(view.nodes.get('access-error').textContent, /could not be checked/);
  assert.equal(view.nodes.get('access-submit').disabled, false);
  fail = false;
  await form.submit();
  await unlock;
  assert.equal(view.body.locked, false);
});

test('a remembered session reveals the page without checking the password again', async () => {
  const view = page(), target = scope();
  rememberUnlock(target);
  await unlockPage({ document: view.document, scope: target, verify: () => assert.fail('already unlocked') });
  assert.equal(view.body.locked, false);
  assert.equal(view.nodes.get('access-gate').hidden, true);
});

test('both published entry pages load only the gate before unlock', async () => {
  for (const file of ['../index.html', '../app/index.html']) {
    const html = await readFile(new URL(file, import.meta.url), 'utf8');
    assert.match(html, /<body data-access-locked>/);
    const scripts = [...html.matchAll(/<script\b([^>]*)>/g)].map(match => match[1]);
    const executableSources = scripts.filter(attrs => !attrs.includes('application/x-robloxonline-startup'))
      .flatMap(attrs => [...attrs.matchAll(/(?:^|\s)src="([^"]+)"/g)].map(match => match[1]));
    assert.deepEqual(executableSources, [file.includes('/app/') ? 'page-entry.mjs?v=net9' : 'app/page-entry.mjs?v=net9']);
    assert.ok(scripts.some(attrs => attrs.includes('data-after-unlock') && attrs.includes('data-src=')));
    assert.ok(scripts.filter(attrs => attrs.includes('data-after-unlock')).every(attrs => attrs.includes('application/x-robloxonline-startup')));
    assert.match(html, /type="password"[^>]+aria-describedby="access-hint access-error"/);
  }
});
