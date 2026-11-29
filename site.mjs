import { guestLaunchUrl } from './node/gateway-url.mjs?v=net9';
import { temporarySession, TEMPORARY_SESSION_NOTICE } from './node/session-storage.mjs?v=net9';
const $ = (id) => document.getElementById(id);
const frame = $('android-frame');
let packageInfo = null;
let launchUrl;
let openBusy = false;
const temporary = temporarySession(new URLSearchParams(location.search));
if (temporary) {
  const notice = document.createElement('p');
  notice.className = 'network-note';
  notice.textContent = TEMPORARY_SESSION_NOTICE;
  document.querySelector('main').prepend(notice);
  $('save-state').title = TEMPORARY_SESSION_NOTICE;
}

const simd = Uint8Array.of(0,97,115,109,1,0,0,0,1,5,1,96,0,1,123,3,2,1,0,10,10,1,8,0,65,0,253,15,253,98,11);
const tail = Uint8Array.of(0,97,115,109,1,0,0,0,1,4,1,96,0,0,3,2,1,0,10,6,1,4,0,18,0,11);
const supported = typeof WebAssembly === 'object' && WebAssembly.validate(simd) && WebAssembly.validate(tail) && typeof Worker === 'function';
if (supported) {
  $('start').disabled = false;
  $('start').textContent = 'Start Android';
  $('browser-message').textContent = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) ? 'A desktop computer is recommended. Phones and tablets may run out of memory.' : 'Your browser supports the required WebAssembly features.';
} else {
  $('start').textContent = 'Browser unsupported';
  $('browser-message').textContent = 'Open this page in an up-to-date desktop Chrome or Edge.';
}

try {
  launchUrl = guestLaunchUrl(location.href);
  const gateway = launchUrl.searchParams.get('gateway');
  $('network-description').textContent = gateway ? `Android will connect through ${new URL(gateway).host}. You can test game connections after the gateway connects.` : 'A network gateway is required for Android internet access.';
  $('network-note').textContent = gateway ? 'Waiting for the network gateway…' : 'No network gateway is configured. Android runs locally and is offline.';
} catch (error) {
  $('start').disabled = true;
  $('browser-message').textContent = error.message;
}

async function loadPackageInfo() { try {
  const response = await fetch('build-info.json', { cache: 'no-cache' });
  if (!response.ok) throw new Error(`Build information unavailable (${response.status})`);
  packageInfo = await response.json();
  $('package-description').textContent = packageInfo.roblox?.included ? `Roblox ${packageInfo.roblox.version} is ${packageInfo.roblox.preinstalledSnapshot ? 'preinstalled' : 'included'}. ${temporary ? 'Android runs in memory for this temporary session.' : 'Android and the app stay in this browser’s local storage.'}` : 'No Roblox package is included in this build.';
} catch (error) {
  $('package-description').textContent = error.message;
} }
loadPackageInfo();

$('start').addEventListener('click', () => {
  $('start-panel').hidden = true;
  $('player').hidden = false;
  frame.src = launchUrl.href;
});
function send(action) {
  frame.contentWindow?.postMessage({ source: 'browser-android-shell', action }, location.origin);
}
$('save-state').addEventListener('click', () => { if (!temporary) send('save'); });
$('open-roblox').addEventListener('click', () => {
  if (openBusy) return;
  openBusy = true;
  $('open-roblox').disabled = true;
  $('open-roblox').textContent = 'Requesting…';
  $('open-roblox').setAttribute('aria-busy', 'true');
  $('device-status').textContent = 'Requesting Roblox launch…';
  send('open-roblox');
});
$('fullscreen').addEventListener('click', async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await $('player').requestFullscreen();
  } catch { $('device-status').textContent = 'Use your browser’s fullscreen command.'; }
});
window.addEventListener('message', (event) => {
  if (event.origin !== location.origin || event.source !== frame.contentWindow || event.data?.source !== 'browser-android-runtime') return;
  const data = event.data;
  if (typeof data.text === 'string') $('device-status').textContent = data.text;
  if (data.ready) $('save-state').disabled = temporary || data.durableSave === false;
  if (typeof data.openBusy === 'boolean') {
    openBusy = data.openBusy;
    $('open-roblox').textContent = openBusy ? 'Requesting…' : 'Open Roblox';
    $('open-roblox').setAttribute('aria-busy', String(openBusy));
  }
  if (data.robloxInstalled) $('open-roblox').disabled = openBusy;
  if (typeof data.networkText === 'string') $('network-note').textContent = data.networkText;
});
