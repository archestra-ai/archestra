#!/usr/bin/env python3
"""Keep scanned release-candidate archives in Google Cloud Storage.

A merge-queue scan stores the exact image archive it scanned in the `us`
multi-region bucket, under its run, image, architecture and sha256 (archestra-ai/infra
gcp/workload_identity/ci-release-scratch.tf); the GCE runners upload to it
without transfer charges, where a GitHub artifact of the same bytes was
internet egress. Everything else about the candidate (build.json, the scan
evidence and the index) stays in the scan run's GitHub artifacts.

The release relay (release-handoff.py) fetches an archive by the record the
scan run's index holds and refuses any bytes with another sha256, so whoever
can write the bucket can make a release fail but cannot change what it ships.
Uploads are create-only, and each scan job attempt writes a name of its own.

Usage: release-candidate-store.py put <build.json> <archive>
Needs CANDIDATE_STORE_TOKEN, an OAuth access token for the bucket.
"""

import hashlib
import json
import os
from pathlib import Path
import re
import sys
import urllib.error
from urllib.parse import quote, urlencode
import urllib.request

BUCKET = "archestra-ci-release-candidates"
DIGEST = re.compile(r"sha256:([0-9a-f]{64})")
NUMBER = re.compile(r"[0-9]+")
NAME = re.compile(r"[a-z0-9][a-z0-9-]*")
CHUNK = 8 * 1024**2
ATTEMPTS = 4


def object_name(record):
    """The archive's name: the scan job attempt that stored it, and its sha256."""
    digest = DIGEST.fullmatch(str(record.get("archive_digest", "")))
    if (not digest or not all(NUMBER.fullmatch(str(record.get(key, ""))) for key in ("run_id", "run_attempt"))
            or not all(NAME.fullmatch(str(record.get(key, ""))) for key in ("image", "arch"))):
        raise ValueError("Not a scanned candidate record")
    return (f"{record['run_id']}-{record['run_attempt']}/{record['image']}-{record['arch']}/"
            f"sha256-{digest.group(1)}.oci.tar")


def file_digest(path):
    with Path(path).open("rb") as source:
        return "sha256:" + hashlib.file_digest(source, "sha256").hexdigest()


def put(record, path, token, opener=urllib.request.urlopen):
    """Store a scan's archive; True if stored now, False if this name already held it."""
    if file_digest(path) != record.get("archive_digest"):
        raise ValueError("Archive does not match its recorded digest")
    query = urlencode({"uploadType": "media", "name": object_name(record), "ifGenerationMatch": "0"})
    url = f"https://storage.googleapis.com/upload/storage/v1/b/{BUCKET}/o?{query}"
    size = Path(path).stat().st_size
    for attempt in range(1, ATTEMPTS + 1):
        with Path(path).open("rb") as body:
            request = urllib.request.Request(url, data=body, method="POST", headers={
                "Authorization": f"Bearer {token}", "Content-Type": "application/octet-stream",
                "Content-Length": str(size)})
            try:
                with opener(request, timeout=900):
                    return True
            except urllib.error.HTTPError as error:
                if error.code == 412:  # Stored by an earlier try: the name pins the bytes.
                    return False
                if error.code < 500 and error.code != 429 or attempt == ATTEMPTS:
                    raise
            except (urllib.error.URLError, TimeoutError, ConnectionError):
                if attempt == ATTEMPTS:
                    raise
    raise AssertionError("unreachable")


def get(record, destination, token, limit, opener=urllib.request.urlopen):
    """Download a scan's archive; raise unless its bytes have the recorded sha256."""
    url = f"https://storage.googleapis.com/storage/v1/b/{BUCKET}/o/{quote(object_name(record), safe='')}?alt=media"
    for attempt in range(1, ATTEMPTS + 1):
        request = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}"})
        hasher, size = hashlib.sha256(), 0
        try:
            with opener(request, timeout=900) as response, Path(destination).open("wb") as output:
                while chunk := response.read(CHUNK):
                    size += len(chunk)
                    if size > limit:
                        raise ValueError("Stored candidate archive is too large")
                    hasher.update(chunk)
                    output.write(chunk)
            break
        except urllib.error.HTTPError as error:
            if error.code < 500 and error.code != 429 or attempt == ATTEMPTS:
                raise ValueError(f"Stored candidate archive unavailable: HTTP {error.code}") from error
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            if attempt == ATTEMPTS:
                raise
    if "sha256:" + hasher.hexdigest() != record["archive_digest"]:
        Path(destination).unlink(missing_ok=True)
        raise ValueError("Stored candidate bytes differ from the successful scan")


def main():
    if len(sys.argv) != 4 or sys.argv[1] != "put":
        sys.exit(__doc__)
    record = json.loads(Path(sys.argv[2]).read_text())
    stored = put(record, sys.argv[3], os.environ["CANDIDATE_STORE_TOKEN"])
    print(f"{'Stored' if stored else 'Already stored'}: gs://{BUCKET}/{object_name(record)}")


if __name__ == "__main__":
    try:
        main()
    except (KeyError, ValueError, OSError, json.JSONDecodeError) as error:
        sys.exit(f"Release candidate store failed: {error}")
