// The guest OS executes in the Vetro WebAssembly worker. This module only
// coordinates the included app, persistence controls and the surrounding page.
import { createHostClockSync } from '../node/host-clock.mjs';
import { createAppLaunch } from '../node/app-launch.mjs?v=net7';
import { temporarySession, TEMPORARY_SESSION_NOTICE } from '../node/session-storage.mjs?v=net7';
const temporary = temporarySession(new URLSearchParams(location.search));
const PACKAGE = 'com.roblox.client';
let launchBusy = false;
let launchState = 'idle';
let launcher = null;
const status = document.createElement('p');
status.className = 'included-app-status';
status.setAttribute('role', 'status');
document.querySelector('header').after(status);
const report = (text, more = {}) => {
  status.textContent = text;
  window.parent.postMessage({ source: 'browser-android-runtime', text, ...more, openBusy: launchBusy, launchState, temporary, durableSave: !temporary }, location.origin);
};
let ready = false;
const clock = createHostClockSync({ shell: (command) => window.vetroAndroid.shell(command) });
window.vetroClock = { sync: clock.sync, status: clock.status };
const clockError = (error) => console.warn(`Android clock: ${error.message}`);
const ipcBusy = () => window.vetroState?.stats?.adb?.streams?.some((stream) => !stream.closed) ?? false;
document.addEventListener('visibilitychange', () => {
  if (ready && !launchBusy && !ipcBusy() && document.visibilityState === 'visible') clock.sync().catch(clockError);
});
let installed = false;
const appLaunch = createAppLaunch({
  syncClock: () => clock.sync(),
  open: async () => {
    // Reuse the catalog's Worker open operation (am start without -W).
    // Its package-manager fallback resolves preinstalled apps once; an APK
    // installed here already supplies its exact manifest launcher.
    const result = await window.vetroAndroid.open(PACKAGE, launcher);
    if (result?.component?.startsWith(PACKAGE + '/')) launcher = result.component.slice(PACKAGE.length + 1);
    return result;
  },
  onState: ({ phase, busy, error }) => {
    launchBusy = busy;
    launchState = phase;
    const text = busy ? 'Requesting Roblox launch…' : error ? `Roblox launch request failed: ${error}` : 'Roblox launch requested. It may take a while to appear.';
    report(text, { ready, robloxInstalled: installed });
  },
});
let lastNetwork = '';
function networkText() {
  const gateway = window.vetroState?.stats?.gateway;
  if (!gateway) {
    const query = new URLSearchParams(location.search);
    return query.has('gateway') && query.get('net') !== 'offline' ? 'Waiting for the network gateway…' : 'No network gateway is configured. Android is offline.';
  }
  if (gateway.state === 'online') {
    if (gateway.udp === true) return gateway.udpRefused > 0 ? 'Gateway connected. Some UDP traffic was refused; check the gateway destination settings if a game cannot connect.' : 'Network gateway connected. TCP, DNS, and UDP are available for testing.';
    return 'Network gateway connected for TCP and DNS. This gateway does not provide UDP.';
  }
  if (gateway.state === 'unreachable') return 'The network gateway is unreachable. Check that it is running.';
  if (gateway.state === 'idle') return 'Network gateway configured. Connections open as Android needs them.';
  return 'Connecting to the network gateway…';
}
setInterval(() => {
  if (!ready) return;
  const text = networkText();
  if (text === lastNetwork) return;
  lastNetwork = text;
  report(launchBusy ? status.textContent : installed ? `Android ready. Roblox is installed. ${text}` : text, { ready, robloxInstalled: installed, networkText: text });
}, 1000);
window.addEventListener('message', async (event) => {
  if (event.origin !== location.origin || event.source !== window.parent || event.data?.source !== 'browser-android-shell') return;
  if (!ready) return;
  if (event.data.action === 'save') {
    if (temporary) report(TEMPORARY_SESSION_NOTICE, { ready });
    else document.getElementById('save').click();
  }
  if (event.data.action === 'open-roblox' || event.data.action === 'retry-roblox') {
    if (!installed) return;
    appLaunch.launch().catch(() => {}); // onState reports failures and permits retry.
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
  report('Preparing Android…');
  await clock.sync();
  ready = true;
  clock.start({ shouldSync: () => ready && !launchBusy && document.visibilityState === 'visible' && !ipcBusy(), onError: clockError });
  report('Android is running on your device. Checking Roblox…', { ready: true });
  const response = await fetch('../build-info.json', { cache: 'no-cache' });
  if (!response.ok) throw new Error(`Build information unavailable (${response.status})`);
  const build = await response.json();
  if (await hasRoblox()) {
    installed = true;
    const text = networkText();
    report(`Android ready. Roblox is installed. ${text}`, { ready: true, robloxInstalled: true, networkText: text });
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
  launcher = result.info.launcher ?? null;
  if (temporary) report(`Roblox installed. ${TEMPORARY_SESSION_NOTICE}`, { ready: true, robloxInstalled: true });
  else {
    report('Roblox installed. Saving Android to this browser…', { ready: true, robloxInstalled: true });
    document.getElementById('save').click();
  }
  const verified = await window.vetroAndroid.shell(`pm path ${PACKAGE}`);
  if (!/package:/.test(verified.stdout ?? '')) throw new Error('Android did not confirm the Roblox installation.');
  installed = true;
  const text = networkText();
  report(`Android ready. Roblox is installed. ${text}`, { ready: true, robloxInstalled: true, networkText: text });
}
window.browserAndroidSetup = prepareIncludedApp();
window.browserAndroidSetup.catch((error) => report(`Android app setup failed: ${error.message}`, { ready }));
