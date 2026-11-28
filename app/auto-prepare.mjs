// Local build automation only. This code runs Android in the browser and
// sends the newly built, account-free image to the local artifact receiver.
const query = new URLSearchParams(location.search);
const token = query.get('buildToken');
if (query.get('prepare') === '1' && query.get('auto') === '1' && token) {
  const state = window.browserBuild = { phase: 'starting' };
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve,ms));
  let lastReport = 0;
  async function post(path,body,json=true) {
    const headers = {'X-Build-Token':token};
    if(json) headers['Content-Type']='application/json';
    const response = await fetch(path,{method:'POST',headers,body:json?JSON.stringify(body):body});
    if(!response.ok) throw new Error(`${path}: HTTP ${response.status}: ${(await response.text()).slice(0,300)}`);
    return response.json();
  }
  async function report(phase,extra={}) {
    Object.assign(state,{phase,...extra});
    const note=document.getElementById('prepare-status');
    if(note) note.textContent=phase;
    await post('/build/report',{phase,...extra});
  }
  const heartbeat=setInterval(()=>{
    if(Date.now()-lastReport<15000) return;
    lastReport=Date.now();
    post('/build/report',{phase:state.phase,progress:document.getElementById('progress-text')?.textContent,packageStatus:document.getElementById('apk-status')?.textContent}).catch(()=>{});
  },5000);
  (async()=>{
    await report('loading-android');
    while(!window.browserAndroidSetup || !window.vetroSnapshot) await pause(250);
    state.phase='installing-roblox';
    await window.browserAndroidSetup;
    const install=window.vetroAndroid.state().installs.at(-1);
    const registry=await window.vetroFiles.panel.rpc('read',{path:'/data/system/packages.list',offset:0,length:1048576});
    if(!new TextDecoder().decode(registry.data).split('\n').some(x=>x.startsWith('com.roblox.client '))) throw new Error('Android did not register Roblox as installed');
    await report('roblox-installed',{package:'com.roblox.client',version:'2.748.1527',installerOutput:install?.output??'present in Android package registry'});
    // Avoid launching or logging into an app in a publicly shared image.
    await window.vetroAndroid.shell('am force-stop com.roblox.client; input keyevent KEYCODE_HOME; sync');
    await report('exporting-preinstalled-image');
    const result=await window.vetroSnapshot.export({level:'small',timeoutMs:900000});
    state.export=result;
    await report('uploading-preinstalled-image',{key:result.key,size:result.blob.size});
    await post('/build/metadata',{key:result.key,meta:result.meta});
    let captured;
    for(let attempt=0;attempt<3;attempt++) {
      try { captured=await post(`/build/snapshot?key=${encodeURIComponent(result.key)}`,result.blob,false); break; }
      catch(error) { if(attempt===2)throw error; await pause(2000); }
    }
    await report('captured-preinstalled-image',{key:result.key,size:result.blob.size,sha256:captured.sha256});
    clearInterval(heartbeat);
  })().catch(async(error)=>{
    state.phase='error'; state.error=String(error.stack||error);
    clearInterval(heartbeat);
    const note=document.getElementById('prepare-status');if(note)note.textContent=state.error;
    await post('/build/report',{phase:'error',error:state.error}).catch(()=>{});
  });
}
