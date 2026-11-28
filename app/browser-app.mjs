// The guest OS executes in the Vetro WebAssembly worker. This module only
// coordinates the included app, persistence controls and the surrounding page.
const PACKAGE = 'com.roblox.client';
const status = document.createElement('p');
status.className = 'included-app-status';
status.setAttribute('role', 'status');
document.querySelector('header').after(status);
const report = (text, more = {}) => {
  status.textContent = text;
  window.parent.postMessage({ source: 'browser-android-runtime', text, ...more }, location.origin);
};
let ready = false;
window.addEventListener('message', async (event) => {
  if (event.origin !== location.origin || event.source !== window.parent || event.data?.source !== 'browser-android-shell') return;
  if (!ready) return;
  if (event.data.action === 'save') document.getElementById('save').click();
  if (event.data.action === 'open-roblox') {
    try { await window.vetroAndroid.shell(`monkey -p ${PACKAGE} -c android.intent.category.LAUNCHER 1`); }
    catch (error) { report(`Roblox could not open: ${error.message}`, { ready: true, robloxInstalled: true }); }
  }
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function hasRoblox() {
  // The package registry is maintained by Android's package manager. Reading
  // it avoids starting a new pm process on every restored browser visit.
  try {
    const result = await window.vetroFiles.panel.rpc('read', { path: '/data/system/packages.list', offset: 0, length: 1024 * 1024 });
    return new TextDecoder().decode(result.data).split('\n').some((line) => line.startsWith(PACKAGE + ' '));
  } catch {
    const result = await window.vetroAndroid.shell(`pm path ${PACKAGE}`);
    return /package:/.test(result.stdout ?? '');
  }
}

async function prepareIncludedApp() {
  while (window.vetroAndroid?.state().adb.state !== 'ready') {
    const text = document.getElementById('progress-text')?.textContent;
    if (text) report(text);
    await sleep(1000);
  }
  ready = true;
  report('Android is running on your device. Checking Roblox…', { ready: true });
  const response = await fetch('../build-info.json', { cache: 'no-cache' });
  if (!response.ok) throw new Error(`Build information unavailable (${response.status})`);
  const build = await response.json();
  if (await hasRoblox()) {
    report('Android ready. Roblox is installed; guest internet is unavailable.', { ready: true, robloxInstalled: true });
    return;
  }
  if (!build.roblox?.included || !build.roblox.url || !build.roblox.sha256) {
    report('Android ready. Roblox is not included in this build.', { ready: true });
    return;
  }
  report('Preparing the included Roblox app for the first launch…', { ready: true });
  const apkResponse = await fetch(new URL(build.roblox.url, new URL('../', location.href)));
  if (!apkResponse.ok) throw new Error(`Roblox package unavailable (${apkResponse.status})`);
  const bytes = await apkResponse.arrayBuffer();
  const sum = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((x) => x.toString(16).padStart(2, '0')).join('');
  if (sum !== build.roblox.sha256) throw new Error('The bundled Roblox package failed its integrity check.');
  const result = await window.vetroAndroid.install(bytes, 'Roblox.apk', { open: false });
  if (result.info?.package !== PACKAGE) throw new Error('The installed package is not com.roblox.client.');
  report('Roblox installed. Saving Android to this browser…', { ready: true, robloxInstalled: true });
  document.getElementById('save').click();
  const verified = await window.vetroAndroid.shell(`pm path ${PACKAGE}`);
  if (!/package:/.test(verified.stdout ?? '')) throw new Error('Android did not confirm the Roblox installation.');
  report('Android ready. Roblox is installed; guest internet is unavailable.', { ready: true, robloxInstalled: true });
}
window.browserAndroidSetup = prepareIncludedApp();
window.browserAndroidSetup.catch((error) => report(`Android app setup failed: ${error.message}`, { ready }));
