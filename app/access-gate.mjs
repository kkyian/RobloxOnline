// A cosmetic client-side gate, not access control. All site files stay public.
export const PASSWORD_HASH = '7c3024cecd19a02f547539653a7a2d6cfac9ff1594d0b92f904ac96242dc9ea4';
const SESSION_KEY = `robloxonline:unlocked:${PASSWORD_HASH}`;
const MEMORY_KEY = '__robloxOnlineUnlocked';

export async function matchesPassword(value, expectedHash = PASSWORD_HASH, subtle = globalThis.crypto?.subtle) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) return false;
  if (!subtle) throw new Error('Password checking is unavailable.');
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(value));
  const hex = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return hex === expectedHash;
}

export function isUnlocked(scope) {
  if (scope[MEMORY_KEY] === PASSWORD_HASH) return true;
  try {
    // The same-origin Android iframe can inherit an unlock even when storage
    // is unavailable. Reading a cross-origin parent fails without a prompt.
    if (scope.parent !== scope && scope.parent?.[MEMORY_KEY] === PASSWORD_HASH) return true;
  } catch { /* A direct page may have a cross-origin parent. */ }
  try { return scope.sessionStorage.getItem(SESSION_KEY) === '1'; }
  catch { return false; }
}

export function rememberUnlock(scope) {
  scope[MEMORY_KEY] = PASSWORD_HASH;
  try { scope.sessionStorage.setItem(SESSION_KEY, '1'); }
  catch { /* The current page and its iframe still work without storage. */ }
}

export async function unlockPage({ document = globalThis.document, scope = globalThis.window,
  verify = value => matchesPassword(value, PASSWORD_HASH, scope.crypto?.subtle) } = {}) {
  const panel = document.getElementById('access-gate');
  const form = document.getElementById('access-form');
  const input = document.getElementById('access-password');
  const button = document.getElementById('access-submit');
  const error = document.getElementById('access-error');
  const reveal = () => {
    input.value = '';
    panel.hidden = true;
    document.body.removeAttribute('data-access-locked');
  };
  if (isUnlocked(scope)) {
    rememberUnlock(scope);
    reveal();
    return;
  }
  input.focus();
  await new Promise(resolve => {
    let checking = false;
    const submit = async event => {
      event.preventDefault();
      if (checking) return;
      checking = true;
      button.disabled = true;
      error.textContent = '';
      input.removeAttribute('aria-invalid');
      try {
        if (await verify(input.value)) {
          rememberUnlock(scope);
          form.removeEventListener('submit', submit);
          reveal();
          resolve();
        } else {
          error.textContent = 'Incorrect password. Try again.';
          input.setAttribute('aria-invalid', 'true');
          input.focus();
          input.select();
        }
      } catch {
        error.textContent = 'The password could not be checked. Use a current browser over HTTPS or localhost, then try again.';
        input.focus();
      } finally {
        checking = false;
        button.disabled = false;
      }
    };
    form.addEventListener('submit', submit);
  });
}

// Inert declarations in the HTML preserve startup URLs and execution order.
// Neither the runtime modules nor the isolation worker load before unlock.
export async function loadStartupScripts(document = globalThis.document) {
  for (const placeholder of document.querySelectorAll('script[data-after-unlock]')) {
    const script = document.createElement('script');
    if (placeholder.dataset.type) script.type = placeholder.dataset.type;
    script.async = false;
    if (placeholder.dataset.src) {
      script.src = placeholder.dataset.src;
      await new Promise((resolve, reject) => {
        script.onload = resolve;
        script.onerror = () => reject(new Error('The page could not be loaded. Reload to try again.'));
        placeholder.replaceWith(script);
      });
    } else {
      script.textContent = placeholder.textContent;
      placeholder.replaceWith(script);
    }
  }
}
