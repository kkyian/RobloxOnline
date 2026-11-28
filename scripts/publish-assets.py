#!/usr/bin/env python3
"""Publish an already verified static asset pack to companion Pages sites."""
import argparse
import json
from pathlib import Path
import subprocess

parser = argparse.ArgumentParser()
parser.add_argument('pack', type=Path)
args = parser.parse_args()
pack = args.pack.resolve()
index = json.loads((pack / 'runtime/asset-index.json').read_text())

def run(*command, cwd=None, capture=False):
    result = subprocess.run(command, cwd=cwd, text=True, stdout=subprocess.PIPE if capture else None, check=True)
    return result.stdout.strip() if capture else ''

published = []
for number, url in enumerate(index['shards'], 1):
    name = f'browser-android-assets-{number}'
    full = f'kkyian/{name}'
    expected = f'https://kkyian.github.io/{name}/'
    if url != expected:
        raise SystemExit(f'Unexpected asset destination: {url}')
    directory = pack / 'shards' / str(number - 1)
    size = sum(path.stat().st_size for path in directory.rglob('*') if path.is_file() and '.git' not in path.parts)
    if size >= 900 * 1024 * 1024:
        raise SystemExit(f'{name} exceeds the intended Pages size limit')
    (directory / '.nojekyll').touch()
    (directory / 'index.html').write_text('<!doctype html><meta charset="utf-8"><title>RobloxOnline assets</title><p>Immutable Android image files for <a href="https://kkyian.github.io/RobloxOnline/">RobloxOnline</a>.</p>')
    (directory / 'README.md').write_text('# RobloxOnline assets\n\nContent-addressed system image and application chunks for https://github.com/kkyian/RobloxOnline. See that repository for the image manifest, integrity checks, source references and third-party notices.\n')
    if not (directory / '.git').exists():
        run('git','init','-b','main',cwd=directory)
        run('git','remote','add','origin',f'https://github.com/{full}.git',cwd=directory)
    exists = subprocess.run(['gh','api',f'repos/{full}','--silent'],stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,text=True)
    if exists.returncode:
        if '404' not in exists.stderr:
            raise SystemExit(exists.stderr)
        run('gh','repo','create',full,'--public','--description','Static, integrity-checked image chunks for RobloxOnline')
    run('git','-c','core.compression=1','add','.',cwd=directory)
    changes = subprocess.run(['git','diff','--cached','--quiet'],cwd=directory)
    if changes.returncode:
        run('git','-c','user.name=Codex','-c','user.email=codex@users.noreply.github.com','commit','-m','Publish verified browser Android image chunks',cwd=directory)
    run('git','push','-u','origin','main',cwd=directory)
    pages = subprocess.run(['gh','api',f'repos/{full}/pages','--silent'],stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,text=True)
    if pages.returncode:
        if '404' not in pages.stderr:
            raise SystemExit(pages.stderr)
        run('gh','api','--method','POST',f'repos/{full}/pages','-f','source[branch]=main','-f','source[path]=/','--silent')
    published.append({'repository':full,'url':url,'assetBytes':size})
    print(json.dumps(published[-1]),flush=True)
(pack / 'published.json').write_text(json.dumps(published,indent=2)+'\n')
