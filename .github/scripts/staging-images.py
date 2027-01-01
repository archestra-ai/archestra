#!/usr/bin/env python3
"""Hand a complete set of staging image digests from the main queue to its push."""

from concurrent.futures import ThreadPoolExecutor
import datetime as dt
import gzip
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
import urllib.request


# Share the release publisher's GitHub pagination, retries, artifact checksum
# verification and inventory. Staging does not read release candidates.
SPEC = importlib.util.spec_from_file_location('handoff', Path(__file__).with_name('release-handoff.py'))
handoff = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(handoff)
REGISTRY = 'ghcr.io/archestra-ai/ci'
REPOSITORY = 'archestra-ai/archestra'
WORKFLOW = 'platform-e2e-tests.yml'
FILENAME = 'staging-images.json'
SIGNER = f'{REPOSITORY}/.github/workflows/build-native-multi-arch-image.yml'
QUEUE = 'refs/heads/gh-readonly-queue/main/'
SHA = handoff.SHA
DIGEST = handoff.DIGEST
SLIM = f'{REGISTRY}/platform-slim'
MAX_LAYER = 128 * 1024**2


class MissingReceipt(Exception):
    """GitHub confirmed there was no queue build or no staging receipt."""


def affects_staging(path):
    if path.startswith('platform/'):
        if path == 'platform/desktop/release.lock.json':
            return True
        # Desktop sources, test suites and tools outside the Docker and Helm inputs.
        return not (path.startswith(('platform/desktop/', 'platform/e2e-tests/',
                                    'platform/tools/docs-screenshots/', 'platform/helm/archestra/tests/',
                                    'platform/benchmarks/'))
                    or path in ('platform/AGENTS.md', 'platform/dev/RELEASE.md')
                    or re.fullmatch(r'platform/(backend|frontend|shared)/.*\.test\.tsx?', path))
    return path.startswith((
        '.github/actions/build-docker-image/', '.github/actions/setup-docker-builder/',
        '.github/actions/dhi-login/', '.github/actions/setup-uv/',
        '.github/actions/github-download-artifact/', '.github/actions/github-upload-artifact/',
    )) or path in {
        '.github/workflows/build-native-multi-arch-image.yml', '.github/workflows/build-agent-catalog-images.yml',
        '.github/workflows/build-runtime-egress-docker-image.yml',
        '.github/workflows/build-base-mcp-server-docker-image.yml', '.github/workflows/build-p4-shim-docker-image.yml',
        '.github/workflows/build-sandbox-base-docker-image.yml', '.github/workflows/deploy-dev-platform-images.yml',
        '.github/workflows/on-commits-to-main.yml', '.github/workflows/platform-e2e-tests.yml',
        '.github/scripts/agent-image-inputs.py', '.github/scripts/reuse-unchanged-image.sh',
        '.github/scripts/staging-images.py',
    }


def changed(base, head):
    if not SHA.fullmatch(base) or not SHA.fullmatch(head):
        raise ValueError('Expected exact base and head commits')
    # Two full trees, with no compare-API file limit. Treat renames as delete + add.
    paths = subprocess.check_output(['git', 'diff', '--no-renames', '--name-only', '-z', base, head, '--'])
    return any(affects_staging(os.fsdecode(path)) for path in paths.split(b'\0') if path)


def inventory(sha):
    # Staging uses an external database. Only releases and manual builds
    # also need the quickstart image with its bundled database and tools.
    return sorted(row['image'] for row in handoff.inventory(sha)['include'] if row['image'] != 'platform')


def inspect(ref):
    raw = subprocess.check_output(['docker', 'buildx', 'imagetools', 'inspect', ref, '--format', '{{json .Manifest}}'])
    digest = json.loads(raw)['digest']
    if not DIGEST.fullmatch(digest):
        raise ValueError(f'Invalid image digest for {ref}')
    return digest


def verify_image(image, digest, sha, invocation=None):
    """Verify a publisher's signature and the caller identity in its certificate."""
    if not (re.fullmatch(re.escape(REGISTRY) + r'/[a-z0-9-]+', image)
            and SHA.fullmatch(sha) and DIGEST.fullmatch(digest)):
        raise ValueError('Invalid staging image identity')
    verified = json.loads(handoff.gh([
        'attestation', 'verify', f'oci://{image}@{digest}', '--repo', REPOSITORY,
        '--signer-workflow', SIGNER, '--signer-digest', sha, '--source-digest', sha,
        '--deny-self-hosted-runners', '--format', 'json',
    ]))
    subject = {'name': image, 'digest': {'sha256': digest.removeprefix('sha256:')}}
    workflow = f'https://github.com/{REPOSITORY}/.github/workflows/'
    for row in verified:
        result = row['verificationResult']
        if subject not in result['statement']['subject']:
            continue
        cert = result['signature']['certificate']
        ref = cert['sourceRepositoryRef']
        if cert['buildTrigger'] == 'merge_group' and ref.startswith(QUEUE):
            if cert['buildConfigURI'] != f'{workflow}{WORKFLOW}@{ref}':
                continue
            if invocation is None or cert['runInvocationURI'] == invocation:
                return
        # Previous images may come from recovery or from before the queue rollout.
        if invocation is None and ref == 'refs/heads/main' and cert['buildTrigger'] in ('push', 'workflow_dispatch'):
            if cert['buildConfigURI'] in (f'{workflow}on-commits-to-main.yml@{ref}',
                                         f'{workflow}deploy-dev-platform-images.yml@{ref}'):
                return
    raise ValueError(f'No matching signed provenance for {image} at {sha}')


def benchmark_image(deployed):
    """Pin the deployed slim revision for the isolated daily benchmark."""
    # Only cluster nodes can read the Artifact Registry mirror of GHCR.
    image = re.sub(r'^[a-z0-9-]+-docker\.pkg\.dev/[^/]+/ghcr/', 'ghcr.io/', deployed)
    repository, _, sha = image.rpartition(':')
    if repository != SLIM or not SHA.fullmatch(sha):
        raise ValueError('Expected the deployed platform-slim image tagged with a commit')
    digest = inspect(image)
    verify_image(SLIM, digest, sha)
    return f'{SLIM}@{digest}'


def previous_assets(sha, digest):
    """Resolve the preceding slim frontend without pulling the runtime layers."""
    verify_image(SLIM, digest, sha)

    def manifest(value):
        if not DIGEST.fullmatch(value):
            raise ValueError('Invalid slim manifest digest')
        return json.loads(handoff.command('docker', 'buildx', 'imagetools', 'inspect', f'{SLIM}@{value}', '--raw'))

    index = manifest(digest)
    amd64, = [row['digest'] for row in index['manifests']
              if row.get('platform', {}).get('os') == 'linux' and row['platform'].get('architecture') == 'amd64']
    layer = manifest(amd64)['layers'][-1]
    # Older images have no separate asset layer. Skip the optional carry-over.
    if not 1024 <= layer['size'] <= MAX_LAYER:
        return ''
    if not DIGEST.fullmatch(layer['digest']) or not layer['mediaType'].endswith('gzip'):
        raise ValueError('Unexpected frontend layer')
    return f"previous-assets-digest={layer['digest']}"


def restore_assets(digest, directory, opener=urllib.request.urlopen):
    """Read only flat regular assets from a verified, bounded GHCR blob."""
    if not DIGEST.fullmatch(digest):
        raise ValueError('Invalid frontend layer digest')
    repo = SLIM.removeprefix('ghcr.io/')
    with opener(f'https://ghcr.io/token?service=ghcr.io&scope=repository:{repo}:pull', timeout=10) as response:
        bearer = json.load(response)['token']
    blob = urllib.request.Request(f'https://ghcr.io/v2/{repo}/blobs/{digest}')
    blob.add_unredirected_header('Authorization', f'Bearer {bearer}')
    if directory.is_symlink():
        raise ValueError('Invalid frontend asset destination')
    with tempfile.TemporaryDirectory(dir=directory.parent) as tmp:
        archive = Path(tmp) / 'assets.tar.gz'
        with opener(blob, timeout=30) as response:
            archive.write_bytes(response.read(MAX_LAYER + 1))
        if archive.stat().st_size > MAX_LAYER or handoff.digest(archive) != digest:
            raise ValueError('Invalid frontend layer bytes')
        with gzip.open(archive) as source:
            data = source.read(3 * MAX_LAYER + 1)
        if len(data) > 3 * MAX_LAYER:
            raise ValueError('Oversized frontend layer')
        assets = Path(tmp) / 'assets'
        assets.mkdir()
        with tarfile.open(fileobj=io.BytesIO(data), mode='r:') as files:
            for member in files:
                name = member.name.removeprefix('./')
                if member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE) or member.sparse is not None:
                    continue
                if not re.fullmatch(r'app/frontend/dist/assets/[^./][^/]*', name) or name.endswith('.map'):
                    continue
                with (assets / Path(name).name).open('xb') as output:
                    output.write(files.extractfile(member).read())
        if not any(assets.glob('*.js')):
            raise ValueError('Missing frontend chunks')
        directory.mkdir(parents=True, exist_ok=True)
        for chunk in assets.iterdir():
            chunk.replace(directory / chunk.name)


def record(sha, run, attempt, cache_digest=''):
    names = inventory(sha)
    with ThreadPoolExecutor(6) as pool:
        images = dict(zip(names, pool.map(lambda name: inspect(f'{REGISTRY}/{name}:queue-{sha}-{run}-{attempt}'), names)))
    receipt = {'sha': sha, 'run': run, 'attempt': attempt, 'images': images}
    if DIGEST.fullmatch(cache_digest):
        receipt['cache'] = cache_digest
    return receipt


def load_receipt(sha, request, fetch):
    # The queue may merge while optional report jobs are still running.
    # Check the required gate on the latest attempt of this exact revision.
    root = f'repos/{REPOSITORY}/actions'
    listing = handoff.pages(f'{root}/workflows/{WORKFLOW}/runs?event=merge_group&head_sha={sha}',
                            'workflow_runs', request)
    if not listing:
        raise MissingReceipt(f'No queue run for {sha}')
    runs = [run for run in listing if run['head_sha'] == sha
            and run['repository']['full_name'] == run['head_repository']['full_name'] == REPOSITORY
            and run['event'] == 'merge_group' and run['head_branch'].startswith('gh-readonly-queue/main/')
            and run['path'] == f'.github/workflows/{WORKFLOW}']
    if len(runs) != len(listing):
        raise ValueError(f'Unexpected queue run identity for {sha}')
    latest = max(runs, key=lambda item: item['run_number'])
    run, attempt = int(latest['id']), int(latest['run_attempt'])
    jobs = handoff.pages(f'{root}/runs/{run}/attempts/{attempt}/jobs', 'jobs', request)
    if [j['conclusion'] for j in jobs if j['name'] == 'Merge E2E Test Reports'] != ['success']:
        raise ValueError(f'No successful staging gate for {sha}, run {run}, attempt {attempt}')
    name = f'staging-images-{attempt}'
    # List every attempt. An older receipt alone is a mismatch, not absence.
    artifacts = handoff.pages(f'{root}/runs/{run}/artifacts', 'artifacts', request)
    if not any(row['name'].startswith('staging-images') for row in artifacts):
        raise MissingReceipt(f'No staging receipt for {sha}, run {run}')
    artifact = handoff.archive_metadata(artifacts, name, dt.datetime.now(dt.timezone.utc))
    if artifact['size_in_bytes'] > 65536:
        raise ValueError('Oversized staging artifact')
    with tempfile.TemporaryDirectory() as tmp:
        archive = Path(tmp) / 'receipt.zip'
        fetch(REPOSITORY, artifact, archive)
        handoff.unpack(archive, Path(tmp), [FILENAME], limit=16384)
        receipt = json.loads((Path(tmp) / FILENAME).read_text())
    if (receipt['sha'], receipt['run'], receipt['attempt']) != (sha, run, attempt):
        raise ValueError('Staging artifacts do not match the merged revision and attempt')
    return receipt


def select(sha, request=handoff.api, fetch=handoff.download):
    receipt = load_receipt(sha, request, fetch)
    images = receipt['images']
    if sorted(images) != inventory(sha) or not all(DIGEST.fullmatch(d) for d in images.values()):
        raise ValueError('Invalid or incomplete staging image set')
    # Finish the entire verification pass before the first main tag is written.
    invocation = f"https://github.com/{REPOSITORY}/actions/runs/{receipt['run']}/attempts/{receipt['attempt']}"
    with ThreadPoolExecutor(6) as pool:
        list(pool.map(lambda name: verify_image(f'{REGISTRY}/{name}', images[name], sha, invocation), images))
    return images


def previous_cache(sha, image_digest):
    # Only use layers from the successful queue build behind this main image.
    # A manual rebuild, expired receipt or cache miss just costs a cold build.
    if not SHA.fullmatch(sha) or not DIGEST.fullmatch(image_digest):
        return ''
    try:
        receipt = load_receipt(sha, handoff.api, handoff.download)
    except MissingReceipt:
        return ''
    digest = receipt.get('cache', '')
    return digest if receipt['images']['platform-slim'] == image_digest and DIGEST.fullmatch(digest) else ''


def recent_cache(sha, request=handoff.api, fetch=handoff.download, depth=10):
    # Queue groups build before the groups ahead of them merge, and direct
    # merges or reused images leave no cache. Fall back to the newest cache a
    # successful main queue build recorded within the last few main commits:
    # most layers (dependencies, Rust addons) still match.
    if not SHA.fullmatch(sha):
        return ''
    for row in request(f'repos/{REPOSITORY}/commits?sha={sha}&per_page={depth}'):
        ancestor = row.get('sha', '')
        if not SHA.fullmatch(ancestor):
            return ''
        try:
            receipt = load_receipt(ancestor, request, fetch)
        except (MissingReceipt, ValueError, KeyError):
            continue
        digest = receipt.get('cache', '')
        if DIGEST.fullmatch(digest):
            return digest
    return ''


def promote(sha, images):
    def tag(name):
        repository = f'{REGISTRY}/{name}'
        target = f'{repository}:{sha}'
        subprocess.run(['docker', 'buildx', 'imagetools', 'create', '--tag', target,
                        f'{repository}@{images[name]}'], check=True)
        if inspect(target) != images[name]:
            raise ValueError(f'Published digest differs from queue build for {name}')
    with ThreadPoolExecutor(6) as pool:
        list(pool.map(tag, images))


def publish(sha, request=handoff.api, fetch=handoff.download):
    try:
        images = select(sha, request, fetch)
    except MissingReceipt as error:
        print(f'::notice::{error}. Rebuilding staging images on main.', file=sys.stderr)
        return 'missing'
    promote(sha, images)
    return 'promoted'


def main(command):
    sha = os.environ['GITHUB_SHA']
    if os.environ['GITHUB_REPOSITORY'] != REPOSITORY or not SHA.fullmatch(sha):
        raise ValueError('Unexpected staging repository or revision')
    if command == 'changed':
        print(f"staging={str(changed(os.environ['BASE_SHA'], sha)).lower()}")
    elif command == 'current' and os.environ['GITHUB_EVENT_NAME'] == 'push':
        print(f"deploy={str(not changed(sha, os.environ['MAIN_SHA'])).lower()}")
    elif command == 'verify-reuse' and os.environ['GITHUB_EVENT_NAME'] in ('merge_group', 'push'):
        verify_image(os.environ['IMAGE'], os.environ['SOURCE_DIGEST'], os.environ['PREVIOUS_SHA'])
    elif command == 'benchmark' and os.environ['GITHUB_EVENT_NAME'] in ('schedule', 'workflow_dispatch'):
        print(benchmark_image(os.environ['PLATFORM_IMAGE']))
    elif command == 'previous-assets':
        previous, digest = os.environ['PREVIOUS_SHA'], os.environ['PREVIOUS_DIGEST']
        print(previous_assets(previous, digest), flush=True)
        # A push to main rebuilds only when its merge skipped the queue.
        if os.environ['GITHUB_EVENT_NAME'] in ('merge_group', 'push'):
            cache = previous_cache(previous, digest) or recent_cache(previous)
            print(f'cache-digest={cache}')
    elif command == 'restore-assets':
        restore_assets(os.environ['ASSETS_DIGEST'], Path('platform/docker/prev-static-assets'))
    elif command == 'record' and os.environ['GITHUB_EVENT_NAME'] == 'merge_group':
        value = record(sha, int(os.environ['GITHUB_RUN_ID']), int(os.environ['GITHUB_RUN_ATTEMPT']),
                       os.environ.get('STAGING_CACHE_DIGEST', ''))
        (Path(os.environ['RUNNER_TEMP']) / FILENAME).write_text(json.dumps(value) + '\n')
    elif command == 'promote' and os.environ['GITHUB_EVENT_NAME'] == 'push' and os.environ['GITHUB_REF'] == 'refs/heads/main':
        publication = publish(sha)
        with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
            print(f'publication={publication}', file=output)
    else:
        raise ValueError('Unexpected staging command or event')


if __name__ == '__main__':
    main(sys.argv[1])
