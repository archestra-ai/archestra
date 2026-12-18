#!/usr/bin/env python3
"""Hand a complete set of staging image digests from the main queue to its push."""

from concurrent.futures import ThreadPoolExecutor
import datetime as dt
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


# Share the release publisher's GitHub pagination, retries, artifact checksum
# verification and inventory. Staging does not read release candidates.
SPEC = importlib.util.spec_from_file_location('handoff', Path(__file__).with_name('release-handoff.py'))
handoff = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(handoff)
REGISTRY = 'ghcr.io/archestra-ai/ci'
REPOSITORY = 'archestra-ai/archestra'
WORKFLOW = 'platform-e2e-tests.yml'
FILENAME = 'staging-images.json'
SHA = handoff.SHA
DIGEST = handoff.DIGEST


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
        '.github/actions/dhi-login/', '.github/actions/docker-login/', '.github/actions/setup-uv/',
        '.github/actions/github-download-artifact/', '.github/actions/github-upload-artifact/',
    )) or path in {
        '.github/workflows/build-native-multi-arch-image.yml', '.github/workflows/build-agent-catalog-images.yml',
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
    return sorted(row['image'] for row in handoff.inventory(sha)['include'])


def inspect(ref):
    raw = subprocess.check_output(['docker', 'buildx', 'imagetools', 'inspect', ref, '--format', '{{json .Manifest}}'])
    digest = json.loads(raw)['digest']
    if not DIGEST.fullmatch(digest):
        raise ValueError(f'Invalid image digest for {ref}')
    return digest


def record(sha, run, attempt, cache_digest=''):
    names = inventory(sha)
    with ThreadPoolExecutor(6) as pool:
        images = dict(zip(names, pool.map(lambda name: inspect(f'{REGISTRY}/{name}:queue-{sha}-{run}'), names)))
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
    runs = [run for run in listing if run['head_sha'] == sha
            and run['repository']['full_name'] == run['head_repository']['full_name'] == REPOSITORY
            and run['event'] == 'merge_group' and run['head_branch'].startswith('gh-readonly-queue/main/')
            and run['path'] == f'.github/workflows/{WORKFLOW}']
    if not runs:
        raise ValueError(f'No main queue build for {sha}')
    latest = max(runs, key=lambda item: item['run_number'])
    run, attempt = int(latest['id']), int(latest['run_attempt'])
    jobs = handoff.pages(f'{root}/runs/{run}/attempts/{attempt}/jobs', 'jobs', request)
    if [j['conclusion'] for j in jobs if j['name'] == 'Merge E2E Test Reports'] != ['success']:
        raise ValueError(f'No successful staging gate for {sha}, run {run}, attempt {attempt}')
    name = f'staging-images-{attempt}'
    artifacts = handoff.pages(f'{root}/runs/{run}/artifacts?name={name}', 'artifacts', request)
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
    images = load_receipt(sha, request, fetch)['images']
    if sorted(images) != inventory(sha) or not all(DIGEST.fullmatch(d) for d in images.values()):
        raise ValueError('Invalid or incomplete staging image set')
    return images


def previous_cache(sha, image_digest):
    # Only use layers from the successful queue build behind this main image.
    # A manual rebuild, expired receipt or cache miss just costs a cold build.
    if not SHA.fullmatch(sha) or not DIGEST.fullmatch(image_digest):
        return ''
    receipt = load_receipt(sha, handoff.api, handoff.download)
    digest = receipt.get('cache', '')
    return digest if receipt['images']['platform'] == image_digest and DIGEST.fullmatch(digest) else ''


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


def main(command):
    sha = os.environ['GITHUB_SHA']
    if os.environ['GITHUB_REPOSITORY'] != REPOSITORY or not SHA.fullmatch(sha):
        raise ValueError('Unexpected staging repository or revision')
    if command == 'changed':
        print(f"staging={str(changed(os.environ['BASE_SHA'], sha)).lower()}")
    elif command == 'current' and os.environ['GITHUB_EVENT_NAME'] == 'push':
        print(f"deploy={str(not changed(sha, os.environ['MAIN_SHA'])).lower()}")
    elif command == 'previous-cache' and os.environ['GITHUB_EVENT_NAME'] == 'merge_group':
        digest = previous_cache(os.environ['PREVIOUS_SHA'], os.environ['PREVIOUS_DIGEST'])
        print(f'cache-digest={digest}')
    elif command == 'record' and os.environ['GITHUB_EVENT_NAME'] == 'merge_group':
        value = record(sha, int(os.environ['GITHUB_RUN_ID']), int(os.environ['GITHUB_RUN_ATTEMPT']),
                       os.environ.get('STAGING_CACHE_DIGEST', ''))
        (Path(os.environ['RUNNER_TEMP']) / FILENAME).write_text(json.dumps(value) + '\n')
    elif command == 'promote' and os.environ['GITHUB_EVENT_NAME'] == 'push' and os.environ['GITHUB_REF'] == 'refs/heads/main':
        promote(sha, select(sha))
    else:
        raise ValueError('Unexpected staging command or event')


if __name__ == '__main__':
    main(sys.argv[1])
