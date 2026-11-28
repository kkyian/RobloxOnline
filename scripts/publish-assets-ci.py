#!/usr/bin/env python3
"""Publish verified static byte shards without committing large Git blobs."""
import argparse
import json
from pathlib import Path
import shutil
import subprocess

p = argparse.ArgumentParser()
p.add_argument('--index', type=Path, required=True)
p.add_argument('--repositories', type=Path, required=True)
p.add_argument('--tag', default='android-preinstalled-v1')
args = p.parse_args()
root = Path(__file__).resolve().parent.parent
index = json.loads(args.index.read_text())
release = 'https://github.com/kkyian/RobloxOnline/releases/download/' + args.tag + '/'
sources = {}
for name in index['files']:
    if name == 'roblox/Roblox.apk':
        sources[name] = release + 'Roblox-2.748.1527.apk'
    elif '/snapshots/' in name and name.endswith('.snap'):
        sources[name] = release + name.rsplit('/', 1)[-1]
    elif name.startswith('aosp/'):
        sources[name] = 'https://pub-06e88fdd7f374fffb06844d60083f2ae.r2.dev/' + name
    else:
        raise SystemExit('Unmapped source file: ' + name)

def run(*command, cwd=None, capture=False):
    result = subprocess.run(command,cwd=cwd,text=True,check=True,stdout=subprocess.PIPE if capture else None)
    return result.stdout.strip() if capture else ''

published = []
for shard, url in enumerate(index['shards']):
    name = f'browser-android-assets-{shard + 1}'
    full = f'kkyian/{name}'
    if url != f'https://kkyian.github.io/{name}/':
        raise SystemExit('Unexpected publication destination: ' + url)
    directory = args.repositories.resolve() / name
    directory.mkdir(parents=True,exist_ok=True)
    (directory / '.github/workflows').mkdir(parents=True,exist_ok=True)
    shutil.copyfile(root/'scripts/asset-ci/build-assets.py',directory/'build-assets.py')
    shutil.copyfile(root/'scripts/asset-ci/publish.yml',directory/'.github/workflows/publish.yml')
    shutil.copyfile(args.index,directory/'asset-index.json')
    (directory/'source-map.json').write_text(json.dumps(sources,indent=2)+'\n')
    (directory/'README.md').write_text('# RobloxOnline static assets\n\nGitHub Actions downloads and verifies immutable OS/app byte ranges, then publishes this shard to Pages. Android itself runs only in the visitor\'s browser. Source, notices and image provenance: https://github.com/kkyian/RobloxOnline.\n')
    if not (directory/'.git').exists():
        run('git','init','-b','main',cwd=directory)
        run('git','remote','add','origin',f'https://github.com/{full}.git',cwd=directory)
    existing = subprocess.run(['gh','api',f'repos/{full}','--silent'],stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,text=True)
    if existing.returncode:
        if '404' not in existing.stderr: raise SystemExit(existing.stderr)
        run('gh','repo','create',full,'--public','--description','Verified static Android image files for RobloxOnline')
    run('git','add','.',cwd=directory)
    changed = subprocess.run(['git','diff','--cached','--quiet'],cwd=directory)
    if changed.returncode:
        run('git','-c','user.name=Codex','-c','user.email=codex@users.noreply.github.com','commit','-m','Build verified static image files on GitHub Actions',cwd=directory)
    run('git','push','-u','origin','main',cwd=directory)
    pages = subprocess.run(['gh','api',f'repos/{full}/pages','--silent'],stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,text=True)
    if pages.returncode:
        if '404' not in pages.stderr: raise SystemExit(pages.stderr)
        run('gh','api','--method','POST',f'repos/{full}/pages','-f','build_type=workflow','--silent')
    run('gh','workflow','run','publish.yml','--repo',full,'-f',f'shard={shard}')
    published.append({'repository':full,'url':url,'shard':shard})
    print(json.dumps(published[-1]),flush=True)
(args.repositories/'published.json').write_text(json.dumps(published,indent=2)+'\n')
