# sandbox-base

The image every code sandbox pod runs: the apt toolbelt, the `pip`→`uv` shim,
the uv project, and the venv with the default deps. A sandbox pod runs as an
unprivileged user, so everything a sandbox starts with is built in here.

Each release publishes it as `ghcr.io/archestra-ai/sandbox-base:<version>`;
`ARCHESTRA_CODE_RUNTIME_IMAGE` points the platform at another build.

## Updating python deps

Edit `pyproject.toml`, then regenerate the hashed lockfile (requires `uv`):

```
make update-lockfile
```

The published runtime uses a digest-pinned DHI Python base and copies uv from
the pinned upstream uv image. Keep both on Python 3.14 and Debian 13 when
moving either source.
