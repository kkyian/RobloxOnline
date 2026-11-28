#!/usr/bin/env python3
"""Mirror Vetro Android bytes as verified, compressed, sharded Pages objects.

Output: runtime/ (metadata + asset index) and shards/0/, shards/1/, ...
Raw source chunks in cache/ permit interrupted downloads to resume. The
original disk.json bytes are retained because they identify the snapshot.
"""
import argparse
import concurrent.futures
import gzip
import hashlib
import json
import os
from pathlib import Path
import shutil
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_BASE = ('https://pub-06e88fdd7f374fffb06844d60083f2ae.r2.dev/aosp/'
                'android-15.0.0_r36-BP1A.250505.005.D1-f08b79e/')
DEFAULT_KEY = '1779b7baf2263ed9b05d78ae538c0480'

def download(url, start=None, end=None):
    headers = {'User-Agent': 'Mozilla/5.0', 'Origin': 'http://127.0.0.1:8080'}
    if start is not None:
        headers['Range'] = f'bytes={start}-{end}'
    for attempt in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=90) as response:
                if start is not None and response.status != 206:
                    raise RuntimeError(f'{url}: expected Range response, got {response.status}')
                data = response.read()
            if start is not None and len(data) != end - start + 1:
                raise RuntimeError(f'{url}: short chunk at {start}: {len(data)}')
            return data
        except (OSError, RuntimeError) as error:
            if isinstance(error, urllib.error.HTTPError) and 400 <= error.code < 500 and error.code != 429:
                raise
            if attempt == 4:
                raise
            time.sleep(min(8, 0.5 * 2 ** attempt))

def atomic_write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + f'.{threading.get_ident()}.part')
    temporary.write_bytes(data)
    os.replace(temporary, path)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--base', default=DEFAULT_BASE)
    parser.add_argument('--key', default=DEFAULT_KEY)
    parser.add_argument('--chunk-mib', type=int, default=4)
    parser.add_argument('--shard-mib', type=int, default=850)
    parser.add_argument('--jobs', type=int, default=4)
    parser.add_argument('--shard-base-template', default='../shards/{index}/',
                        help='Pages site URL, e.g. https://account.github.io/android-assets-{index}/')
    parser.add_argument('--without-snapshot', action='store_true')
    parser.add_argument('--extra-file', action='append', default=[], metavar='VIRTUAL_PATH=LOCAL_FILE',
                        help='Add an existing local file at an index-relative virtual path')
    args = parser.parse_args()
    base = args.base.rstrip('/') + '/'
    out = args.out.resolve()
    runtime = out / 'runtime'
    cache = out / 'cache'
    objects_dir = out / 'objects'
    version = base.rstrip('/').split('/')[-1]
    prefix = f'aosp/{version}/'
    chunk_size = args.chunk_mib * 1024 * 1024
    shard_limit = args.shard_mib * 1024 * 1024
    if not 0 < chunk_size < 40 * 1024 * 1024:
        raise SystemExit('--chunk-mib must be between 1 and 39')

    def metadata(path, optional=False):
        dest = runtime / prefix / path
        if dest.exists():
            return dest.read_bytes()
        try:
            data = download(urllib.parse.urljoin(base, path))
        except urllib.error.HTTPError as error:
            if optional and error.code == 404:
                return None
            raise
        atomic_write(dest, data)
        return data

    manifest = json.loads(metadata('manifest.json'))
    layout = json.loads(metadata('web/disk.json'))
    required = {'boot.img', 'vendor_boot.img', 'init_boot.img'}
    for file in layout['files']:
        required.add(urllib.parse.urljoin('web/', file['path']))
    definitions = {f['path']: dict(f) for f in manifest['files'] if f['path'] in required}
    for file in layout['files']:
        path = urllib.parse.urljoin('web/', file['path'])
        definitions.setdefault(path, {'path': path, 'size': file['size'], 'sha256': file.get('sha256')})
    if not args.without_snapshot:
        info = json.loads(metadata(f'snapshots/{args.key}.json'))
        snapshot_path = f'snapshots/{args.key}.snap'
        definitions = {snapshot_path: {'path': snapshot_path, 'size': info['size'], 'sha256': info['sha256']}, **definitions}
        metadata(f'snapshots/{args.key}.blocks.json', optional=True)
    for extra in args.extra_file:
        virtual, separator, filename = extra.partition('=')
        if not separator or not virtual or virtual.startswith('/') or '..' in Path(virtual).parts:
            raise SystemExit('--extra-file must be VIRTUAL_PATH=LOCAL_FILE with a relative virtual path')
        local = Path(filename).resolve(strict=True)
        definitions['__extra__/' + virtual] = {'path': virtual, 'indexPath': virtual,
                                             'size': local.stat().st_size, 'localPath': local}

    object_defs = {}
    files = {}
    lock = threading.Lock()
    shard_number = 0
    shard_size = 0
    shard_sizes = [0]

    def write_checkpoint(complete=False):
        nonlocal shard_number, shard_size
        # Assignment stays stable as subsequent files are packaged. A partial
        # index is therefore useful for starting snapshot tests during download.
        for digest, obj in object_defs.items():
            if 'shard' in obj:
                continue
            if shard_size and shard_size + obj['storedSize'] > shard_limit:
                shard_sizes[shard_number] = shard_size
                shard_number += 1
                shard_sizes.append(0)
                shard_size = 0
            obj['shard'] = shard_number
            target = out / 'shards' / str(shard_number) / obj['path']
            target.parent.mkdir(parents=True, exist_ok=True)
            source = objects_dir / Path(obj['path']).name
            if not target.exists() or target.stat().st_size != source.stat().st_size:
                if target.exists():
                    target.unlink()
                try:
                    os.link(source, target)
                except OSError:
                    shutil.copyfile(source, target)
            shard_size += obj['storedSize']
        shard_sizes[shard_number] = shard_size
        for number in range(shard_number + 1):
            shard = out / 'shards' / str(number)
            shard.mkdir(parents=True, exist_ok=True)
            (shard / '.nojekyll').touch()
        if complete:
            expected = {out / 'shards' / str(obj['shard']) / obj['path'] for obj in object_defs.values()}
            for old in (out / 'shards').glob('*/chunks/*'):
                if old not in expected:
                    old.unlink()
        index = {'format': 'pages-chunk-assets', 'version': 1,
                 'shards': [args.shard_base_template.format(index=n, number=n + 1) for n in range(shard_number + 1)],
                 'files': files, 'objects': object_defs}
        atomic_write(runtime / 'asset-index.json', (json.dumps(index, separators=(',', ':')) + '\n').encode())
        shutil.copyfile(Path(__file__).resolve().parent.parent / 'app' / 'asset-fetch.mjs', runtime / 'asset-fetch.mjs')
        report = {'complete': complete, 'manifest': prefix + 'manifest.json',
                  'snapshotKey': None if args.without_snapshot else args.key,
                  'sourceBytes': sum(f['size'] for f in files.values()),
                  'storedBytes': sum(shard_sizes), 'objects': len(object_defs),
                  'shards': [{'index': n, 'bytes': size, 'url': index['shards'][n]} for n, size in enumerate(shard_sizes)]}
        atomic_write(out / 'report.json', (json.dumps(report, indent=2) + '\n').encode())
        return report

    def package_chunk(path, number, size, local_path=None):
        start = number * chunk_size
        end = min(size, start + chunk_size) - 1
        raw_path = cache / path / f'{number:05d}.bin'
        if raw_path.exists() and raw_path.stat().st_size == end - start + 1:
            data = raw_path.read_bytes()
        else:
            if local_path is None:
                data = download(urllib.parse.urljoin(base, path), start, end)
            else:
                with local_path.open('rb') as source:
                    source.seek(start)
                    data = source.read(end - start + 1)
            atomic_write(raw_path, data)
        if not any(data):
            return number, None
        digest = hashlib.sha256(data).hexdigest()
        existing_gzip = objects_dir / (digest + '.gz')
        existing_raw = objects_dir / (digest + '.bin')
        if existing_gzip.exists() or existing_raw.exists():
            existing = existing_gzip if existing_gzip.exists() else existing_raw
            encoding = 'gzip' if existing.suffix == '.gz' else 'identity'
            name = existing.name
            stored_size = existing.stat().st_size
            payload = None
        else:
            compressed = gzip.compress(data, compresslevel=1, mtime=0)
            encoding = 'gzip' if len(compressed) + 64 < len(data) else 'identity'
            payload = compressed if encoding == 'gzip' else data
            name = digest + ('.gz' if encoding == 'gzip' else '.bin')
            stored_size = len(payload)
        with lock:
            if digest not in object_defs:
                if payload is not None:
                    atomic_write(objects_dir / name, payload)
                object_defs[digest] = {'path': f'chunks/{name}', 'size': len(data),
                                       'storedSize': stored_size, 'encoding': encoding}
        return number, digest

    for path, file in definitions.items():
        size = file['size']
        count = (size + chunk_size - 1) // chunk_size
        chunks = [None] * count
        print(f'Packaging {path}: {size:,} bytes, {count} chunks', flush=True)
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as pool:
            futures = [pool.submit(package_chunk, path, number, size, file.get('localPath')) for number in range(count)]
            done = 0
            for future in concurrent.futures.as_completed(futures):
                number, digest = future.result()
                chunks[number] = digest
                done += 1
                if done % 16 == 0 or done == count:
                    print(f'  {done}/{count}', flush=True)
        hasher = hashlib.sha256()
        for number in range(count):
            hasher.update((cache / path / f'{number:05d}.bin').read_bytes())
        got = hasher.hexdigest()
        if file.get('sha256') and got != file['sha256']:
            raise RuntimeError(f'{path}: SHA-256 {got}, expected {file["sha256"]}')
        files[file.get('indexPath', prefix + path)] = {'size': size, 'sha256': got, 'chunkSize': chunk_size, 'chunks': chunks}
        write_checkpoint()
        print(f'  Verified and checkpointed {path}', flush=True)
    report = write_checkpoint(complete=True)
    print(json.dumps(report, indent=2), flush=True)

if __name__ == '__main__':
    main()
