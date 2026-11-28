#!/usr/bin/env python3
"""Replace one Vetro prebuilt snapshot in an existing completed Pages pack.

The original Android disk and manifest are retained byte for byte. Only the
snapshot descriptor and its prebuilt metadata change. Shared compressed objects
are hardlinked; unreferenced objects from the old snapshot are omitted.
"""
import argparse
import concurrent.futures
import copy
import gzip
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import sys
import urllib.parse
import urllib.request

CHUNK = 32 * 1024 * 1024
PREBUILT_CHUNK = 16 * 1024 * 1024
DEFAULT_KEY = '1779b7baf2263ed9b05d78ae538c0480'
DEFAULT_TEMPLATE = 'https://kkyian.github.io/browser-android-assets-{number}/'


def read_json(path):
    return json.loads(path.read_text())


def write_json(path, value, *, compact=False):
    """Replace the inode, since copied runtime files may be hardlinks."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.part')
    options = {'separators': (',', ':')} if compact else {'indent': 2}
    temporary.write_text(json.dumps(value, **options) + '\n')
    os.replace(temporary, path)


def hardlink_or_copy(source, target):
    source, target = Path(source), Path(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.link(source, target)
    except OSError:
        shutil.copyfile(source, target)
    return str(target)


def link_ready(source, target):
    """Link into an already-created directory without per-object FS probes."""
    try:
        os.link(source, target)
    except OSError:
        shutil.copyfile(source, target)


def safe_relative(value):
    path = PurePosixPath(value)
    if path.is_absolute() or '..' in path.parts or not path.parts:
        raise ValueError(f'unsafe relative path: {value!r}')
    return path


def exported_meta(path, snapshot_size, key):
    value = read_json(path)
    # Accept the direct OPFS <key>.json as well as an explicit {meta: ...}
    # export wrapper. Do not copy the old prebuilt info in place of app metadata.
    meta = value.get('meta') if isinstance(value, dict) and 'meta' in value else value
    if not isinstance(meta, dict):
        raise ValueError('exported OPFS metadata must be an object')
    if 'size' in meta and meta['size'] != snapshot_size:
        raise ValueError(f'OPFS metadata size {meta["size"]} does not match snapshot size {snapshot_size}')
    if 'key' in meta and meta['key'] != key:
        raise ValueError(f'OPFS metadata key {meta["key"]!r} does not match {key!r}')
    if not isinstance(meta.get('console'), str) or not isinstance(meta.get('progress'), list):
        raise ValueError('OPFS metadata must include console text and progress events')
    if 'steps' not in meta or not isinstance(meta.get('generations'), list):
        raise ValueError('OPFS metadata must include steps and generations')
    meta = copy.deepcopy(meta)
    meta['size'] = snapshot_size
    meta['why'] = 'preinstalled Roblox'
    meta['prebuilt'] = True
    return meta


def snapshot_url_response(url, expected_size):
    """Open an HTTPS snapshot stream; loopback HTTP is allowed for fixtures."""
    def validate(value):
        parts = urllib.parse.urlsplit(value)
        local = parts.scheme == 'http' and parts.hostname in ('localhost', '127.0.0.1', '::1')
        if parts.scheme != 'https' and not local:
            raise ValueError('--snapshot-url requires HTTPS (loopback HTTP is allowed for tests)')
        if not parts.hostname or parts.username or parts.password:
            raise ValueError('--snapshot-url must name a public host without embedded credentials')
    validate(url)
    request = urllib.request.Request(url, headers={'User-Agent': 'browser-android-snapshot-pack/1',
        'Accept': 'application/octet-stream', 'Accept-Encoding': 'identity'})
    response = urllib.request.urlopen(request, timeout=120)
    try:
        validate(response.url)
        if response.status != 200:
            raise ValueError(f'snapshot response status {response.status}, expected 200')
        length = response.headers.get('Content-Length')
        if length is not None and int(length) != expected_size:
            raise ValueError(f'remote Content-Length {length} does not match OPFS metadata size {expected_size}')
        if response.headers.get('Content-Encoding', 'identity').lower() not in ('identity', ''):
            raise ValueError('remote snapshot must be delivered without HTTP content encoding')
        return response
    except BaseException:
        response.close()
        raise


def read_chunk(stream, size):
    """Read one aligned object even if a stream returns short reads."""
    data = stream.read(size)
    if not data or len(data) == size:
        return data
    parts = bytearray(data)
    while len(parts) < size:
        more = stream.read(size - len(parts))
        if not more:
            break
        parts.extend(more)
    return bytes(parts)


def replace_pack(args):
    source = args.source.resolve(strict=True)
    snapshot = args.snapshot.resolve(strict=True) if args.snapshot is not None else None
    metadata = args.metadata.resolve(strict=True)
    output = args.out.resolve()
    if output.exists():
        raise ValueError(f'output already exists: {output}; choose a new output directory')
    if source == output or source in output.parents:
        raise ValueError('output must not be inside the source pack')
    if args.shard_mib <= 0 or args.shard_mib > 850:
        raise ValueError('--shard-mib must be between 1 and 850')
    if not 1 <= args.jobs <= 64:
        raise ValueError('--jobs must be between 1 and 64')
    if args.snapshot_url and not args.metadata_only:
        raise ValueError('--snapshot-url is supported only with --metadata-only')
    shard_limit = args.shard_mib * 1024 * 1024
    report = read_json(source / 'report.json')
    if report.get('complete') is not True:
        raise ValueError('source pack is incomplete; wait for report.json complete: true')
    index = read_json(source / 'runtime/asset-index.json')
    if index.get('format') != 'pages-chunk-assets' or index.get('version') != 1:
        raise ValueError('unsupported source asset index')
    manifest = safe_relative(report['manifest'])
    prefix = manifest.parent
    snapshot_path = str(prefix / 'snapshots' / f'{args.key}.snap')
    info_relative = prefix / 'snapshots' / f'{args.key}.json'
    if snapshot_path not in index['files']:
        raise ValueError(f'source index does not contain {snapshot_path}')
    original_info = read_json(source / 'runtime' / info_relative)
    if original_info.get('key') != args.key or original_info.get('format') != 'vetro-prebuilt-snapshot':
        raise ValueError('original prebuilt metadata has an unexpected key or format')
    if not isinstance(original_info.get('parts'), dict):
        raise ValueError('original prebuilt metadata is missing machine identity parts')
    before = snapshot.stat() if snapshot is not None else None
    if before is None:
        exported = read_json(metadata)
        raw_meta = exported.get('meta', exported) if isinstance(exported, dict) else None
        expected_size = raw_meta.get('size') if isinstance(raw_meta, dict) else None
        if not isinstance(expected_size, int) or isinstance(expected_size, bool):
            raise ValueError('remote snapshots require an integer size in exported OPFS metadata')
    else:
        expected_size = before.st_size
    if expected_size <= 0:
        raise ValueError('snapshot is empty')
    meta = exported_meta(metadata, expected_size, args.key)

    # Capture descriptors before creating output. Metadata and disk image bytes
    # are immutable inputs; this tool never writes through their hardlinks.
    files = copy.deepcopy(index['files'])
    existing_objects = index['objects']
    candidate_objects = copy.deepcopy(existing_objects)
    output.mkdir(parents=True)
    runtime = output / 'runtime'
    shutil.copytree(source / 'runtime', runtime, copy_function=hardlink_or_copy)
    objects_dir = output / 'objects'
    if not args.metadata_only:
        objects_dir.mkdir()
    new_digests = set()
    descriptors = []
    full_hash = hashlib.sha256()
    prebuilt_hashes = []
    size = 0
    pending_writes = set()
    stream = snapshot.open('rb') if snapshot is not None else snapshot_url_response(args.snapshot_url, expected_size)
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as writes, stream:
        while data := read_chunk(stream, CHUNK):
            size += len(data)
            full_hash.update(data)
            # Asset objects are 32 MiB; the Vetro prebuilt protocol still
            # verifies independently aligned 16 MiB pieces.
            view = memoryview(data)
            for offset in range(0, len(data), PREBUILT_CHUNK):
                prebuilt_hashes.append(hashlib.sha256(view[offset:offset + PREBUILT_CHUNK]).hexdigest())
            if not any(data):
                descriptors.append(None)
                continue
            digest = hashlib.sha256(data).hexdigest()
            descriptors.append(digest)
            if digest in candidate_objects:
                if candidate_objects[digest]['size'] != len(data):
                    raise ValueError(f'object {digest} has conflicting raw size')
                continue
            compressed = gzip.compress(data, compresslevel=1, mtime=0)
            encoding = 'gzip' if len(compressed) + 64 < len(data) else 'identity'
            payload = compressed if encoding == 'gzip' else data
            name = digest + ('.gz' if encoding == 'gzip' else '.bin')
            if not args.metadata_only:
                pending_writes.add(writes.submit((objects_dir / name).write_bytes, payload))
                if len(pending_writes) >= args.jobs:
                    done, pending_writes = concurrent.futures.wait(pending_writes,
                        return_when=concurrent.futures.FIRST_COMPLETED)
                    for future in done:
                        future.result()
            candidate_objects[digest] = {'path': f'chunks/{name}', 'size': len(data),
                'storedSize': len(payload), 'encoding': encoding}
            new_digests.add(digest)
        for future in concurrent.futures.as_completed(pending_writes):
            future.result()
    if size != expected_size:
        raise ValueError(f'snapshot yielded {size} bytes, expected {expected_size}')
    if snapshot is not None:
        after = snapshot.stat()
        if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
            raise ValueError('snapshot changed while being packaged; export a complete, stable snapshot first')
    files[snapshot_path] = {'size': size, 'sha256': full_hash.hexdigest(),
        'chunkSize': CHUNK, 'chunks': descriptors}

    referenced = {digest for file in files.values() for digest in file['chunks'] if digest is not None}
    missing = referenced.difference(candidate_objects)
    if missing:
        raise ValueError(f'{len(missing)} referenced object definitions are missing')
    # Retain original ordering for shared assets, then append new snapshot data.
    objects = {digest: obj for digest, obj in candidate_objects.items() if digest in referenced}
    shard_number = 0
    shard_sizes = [0]
    reused = 0
    link_tasks = []
    # Completed packers keep every object here. One directory probe avoids
    # hundreds of serialized is_file/stat calls on file-provider filesystems.
    source_has_objects = (source / 'objects').is_dir() if not args.metadata_only else None
    for digest, obj in objects.items():
        if obj['storedSize'] > shard_limit:
            raise ValueError(f'object {digest} exceeds the shard limit')
        if shard_sizes[shard_number] and shard_sizes[shard_number] + obj['storedSize'] > shard_limit:
            shard_number += 1
            shard_sizes.append(0)
        obj['shard'] = shard_number
        obj_path = safe_relative(obj['path'])
        local_object = objects_dir / obj_path.name
        if digest not in new_digests:
            if not args.metadata_only:
                old_obj = existing_objects[digest]
                old_path = source / 'objects' / obj_path.name if source_has_objects else (
                    source / 'shards' / str(old_obj['shard']) / safe_relative(old_obj['path']))
                link_tasks.append((old_path, local_object,
                    output / 'shards' / str(shard_number) / obj_path))
            reused += 1
        elif not args.metadata_only:
            link_tasks.append((None, local_object,
                output / 'shards' / str(shard_number) / obj_path))
        shard_sizes[shard_number] += obj['storedSize']
    if not args.metadata_only:
        for number in range(len(shard_sizes)):
            shard = output / 'shards' / str(number)
            shard.mkdir(parents=True, exist_ok=True)
            (shard / 'chunks').mkdir(exist_ok=True)
            (shard / '.nojekyll').touch()

    def create_links(task):
        old_path, local_object, shard_object = task
        if old_path is not None:
            link_ready(old_path, local_object)
        link_ready(local_object, shard_object)

    # Existing compressed OS/APK bytes are never reread or recompressed when
    # hardlinks are supported. Keep the filesystem work bounded and parallel.
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as links:
        for _ in links.map(create_links, link_tasks):
            pass

    info = copy.deepcopy(original_info)
    info.update({'size': size, 'sha256': full_hash.hexdigest(), 'chunk': PREBUILT_CHUNK,
        'chunks': prebuilt_hashes, 'meta': meta})
    # Old timing/compaction measurements describe the clean snapshot, not this
    # export. Keep its machine identity but drop those now-stale measurements.
    info.pop('measures', None)
    write_json(runtime / info_relative, info)
    shards = [args.shard_base_template.format(index=n, number=n + 1) for n in range(len(shard_sizes))]
    new_index = {'format': 'pages-chunk-assets', 'version': 1,
        'shards': shards, 'files': files, 'objects': objects}
    write_json(runtime / 'asset-index.json', new_index, compact=True)
    new_report = {'complete': True, 'manifest': str(manifest), 'snapshotKey': args.key,
        'sourceBytes': sum(file['size'] for file in files.values()),
        'storedBytes': sum(shard_sizes), 'objects': len(objects),
        'shards': [{'index': n, 'bytes': count, 'url': shards[n]} for n, count in enumerate(shard_sizes)],
        'snapshot': {'path': snapshot_path, 'size': size, 'sha256': full_hash.hexdigest(),
            'why': meta['why'], 'reusedObjects': reused, 'newObjects': len(new_digests),
            'omittedObjects': len(set(existing_objects).difference(referenced))}}
    if args.metadata_only:
        new_report['metadataOnly'] = True
    write_json(output / 'report.json', new_report)
    return new_report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, required=True, help='completed existing staged pack')
    snapshot_source = parser.add_mutually_exclusive_group(required=True)
    snapshot_source.add_argument('--snapshot', type=Path, help='exported OPFS .snap bytes')
    snapshot_source.add_argument('--snapshot-url', help='HTTPS exported .snap URL; requires --metadata-only')
    parser.add_argument('--metadata', type=Path, required=True, help='exported OPFS app metadata .json')
    parser.add_argument('--out', type=Path, required=True, help='new, nonexistent output directory')
    parser.add_argument('--key', default=DEFAULT_KEY)
    parser.add_argument('--jobs', type=int, default=16, help='parallel writes/hardlinks (default: 16)')
    parser.add_argument('--metadata-only', action='store_true',
        help='compute the same final index and metadata without writing binary objects or shards')
    parser.add_argument('--shard-mib', type=int, default=850)
    parser.add_argument('--shard-base-template', default=DEFAULT_TEMPLATE)
    args = parser.parse_args()
    try:
        print(json.dumps(replace_pack(args), indent=2))
    except (OSError, ValueError, KeyError) as error:
        print(f'Error: {error}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
