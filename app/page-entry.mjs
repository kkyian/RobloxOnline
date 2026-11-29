import { unlockPage, loadStartupScripts } from './access-gate.mjs?v=net9';

await unlockPage();
try {
  await loadStartupScripts();
} catch {
  const error = document.createElement('p');
  error.className = 'access-load-error';
  error.setAttribute('role', 'alert');
  error.textContent = 'The page could not be loaded. Reload to try again.';
  document.body.prepend(error);
}
