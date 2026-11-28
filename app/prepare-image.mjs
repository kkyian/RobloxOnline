// This build-only panel uses a direct snapshot Blob, never OPFS writes.
if (new URLSearchParams(location.search).get('prepare') === '1') {
  const panel = document.createElement('section');
  panel.style.cssText = 'margin:1rem;padding:1rem;border:1px solid #6a7b86;';
  panel.innerHTML = '<h2>Prepare the preinstalled image</h2><p id="prepare-status">Waiting for Android and Roblox installation.</p><label>Snapshot compression <select id="prepare-level"><option value="fast">Fast</option><option value="small">Smaller file</option></select></label> <button id="prepare-direct" disabled>Prepare direct download</button><p id="prepare-downloads"></p>';
  document.body.append(panel);
  const note = panel.querySelector('#prepare-status');
  const button = panel.querySelector('#prepare-direct');
  const downloads = panel.querySelector('#prepare-downloads');
  const urls = [];
  const poll = setInterval(() => {
    if (window.vetroAndroid?.state().adb.state === 'ready' && window.vetroSnapshot) {
      button.disabled = false;
      note.textContent = 'Android is ready. Preparing a direct download avoids browser filesystem writes.';
      clearInterval(poll);
    }
  }, 1000);
  button.onclick = async () => {
    button.disabled = true;
    try {
      const current = await window.vetroAndroid.shell('pm path com.roblox.client; am force-stop com.roblox.client; input keyevent KEYCODE_HOME; sync');
      if (!/package:/.test(current.stdout ?? '')) throw new Error('Roblox is not installed yet.');
      note.textContent = 'Creating the prepared snapshot in memory. The guest pauses during compression.';
      const result = await window.vetroSnapshot.export({ level: panel.querySelector('#prepare-level').value });
      for (const url of urls.splice(0)) URL.revokeObjectURL(url);
      downloads.replaceChildren();
      for (const [suffix, blob] of [['.snap', result.blob], ['.json', new Blob([JSON.stringify(result.meta)], { type: 'application/json' })]]) {
        const url = URL.createObjectURL(blob);
        urls.push(url);
        const link = document.createElement('a');
        link.href = url;
        link.download = result.key + suffix;
        link.textContent = suffix === '.snap' ? 'Download prepared snapshot' : 'Download matching metadata';
        link.style.marginRight = '1rem';
        downloads.append(link);
      }
      note.textContent = `Prepared ${result.key}: ${result.blob.size} bytes. Both downloads refer to the same captured machine.`;
    } catch (error) { note.textContent = error.message; }
    finally { button.disabled = false; }
  };
}
