"""A stand-in for `codex` in the tests of `archestra connect`.

    codex_stub.py <log file> <arguments of codex...>

The tests start it through a `codex` shim (a shell script, or `codex.cmd`
on Windows). It writes one JSON line per call to the log file (the same
file as `claude_stub.py`), and changes `$CODEX_HOME/config.toml` (default
`~/.codex`) the way Codex does for:

    plugin marketplace add <url>      [marketplaces.<name>], and a clone
                                      folder under `.tmp/marketplaces`
    plugin marketplace remove <name>  both go; the plugins stay, as in Codex
    plugin add <plugin>@<marketplace> [plugins."<plugin>@<marketplace>"]
    plugin remove <plugin>@<marketplace>
    mcp list                          one row per server of the config, with
                                      "Not logged in" or "OAuth" last
    mcp login <name>                  signs in at once
    mcp logout <name>                 signs out at once (also after
                                      -c mcp_oauth_credentials_store=file)

Like Codex, it edits the text of `config.toml`: a section is added at the
end, and removed with its lines, so the rest of the file stays as it was.

It accepts the commands that bring a marketplace up to date, and changes
nothing for them:

    plugin marketplace upgrade <name>

Any other arguments are an error (exit 2).

It refuses to run (exit 3) while a lock folder of `config.toml` exists. A
call fails (exit 1, nothing changed) when its arguments start with a line
listed in `<log file>.failing.json`. The name a marketplace gives itself is
listed by URL in `<log file>.marketplaces.json`; a URL that is not listed
gets its last part as the name.
"""

import json
import os
import re
import sys

HOME = os.environ.get("USERPROFILE" if os.name == "nt" else "HOME") or ""
CODEX_ENV = os.environ.get("CODEX_HOME") or None
CODEX_HOME = CODEX_ENV or os.path.join(HOME, ".codex")
CONFIG = os.path.join(CODEX_HOME, "config.toml")
CLONES = os.path.join(CODEX_HOME, ".tmp", "marketplaces")


def fail(code, message):
    sys.stderr.write(message + "\n")
    sys.exit(code)


def locks_held():
    found = []
    for suffix in (".lock", ".archestra-lock"):
        if os.path.isdir(CONFIG + suffix):
            found.append(CONFIG + suffix)
    return found


def load(path):
    try:
        with open(path, encoding="utf-8") as file:
            text = file.read()
    except FileNotFoundError:
        return {}
    return json.loads(text) if text.strip() else {}


def read_config():
    try:
        # newline="": the text as it is on disk, like Codex reads it (no
        # "\r\n" to "\n" on Windows).
        with open(CONFIG, encoding="utf-8", newline="") as file:
            return file.read()
    except FileNotFoundError:
        return None


def write_config(text):
    os.makedirs(CODEX_HOME, exist_ok=True)
    # newline="": write "\n" as "\n". Text mode would write "\r\n" on
    # Windows, which Codex does not, and every line of the file would change.
    with open(CONFIG, "w", encoding="utf-8", newline="") as file:
        file.write(text)


def header(table, key):
    bare = re.fullmatch(r"[A-Za-z0-9_-]+", key) is not None
    return "[%s.%s]" % (table, key if bare else json.dumps(key))


def section(text, table, key):
    """The (start, end) line numbers of the section, or None."""
    lines = (text or "").split("\n")
    wanted = {header(table, key), "[%s.%s]" % (table, json.dumps(key))}
    for start, line in enumerate(lines):
        if line.strip() in wanted:
            end = start + 1
            while end < len(lines) and not lines[end].lstrip().startswith("["):
                end += 1
            return start, end
    return None


def section_text(text, table, key):
    found = section(text, table, key)
    if not found:
        return None
    return "\n".join((text or "").split("\n")[found[0] : found[1]])


def add_section(table, key, body):
    text = read_config()
    if section(text, table, key):
        drop_section(table, key)
        text = read_config()
    text = text or ""
    if text and not text.endswith("\n"):
        text += "\n"
    if text.strip():
        text += "\n"
    write_config(text + header(table, key) + "\n" + body)


def drop_section(table, key):
    text = read_config()
    found = section(text, table, key)
    if not found:
        return False
    lines = text.split("\n")
    start, end = found
    # The blank lines of its end are its own; the last section also takes
    # the blank line before it.
    if end >= len(lines) - 1 and start > 0 and not lines[start - 1].strip():
        start -= 1
    rest = lines[:start] + lines[end:]
    new = "\n".join(rest)
    if not new.strip():
        os.remove(CONFIG)
    else:
        write_config(new.rstrip("\n") + "\n")
    return True


def tidy(folder):
    """Removes empty folders from `folder` up to the Codex home."""
    stop = os.path.abspath(CODEX_HOME)
    folder = os.path.abspath(folder)
    while folder.startswith(stop) and folder != stop:
        try:
            os.rmdir(folder)
        except OSError:
            return
        folder = os.path.dirname(folder)


def marketplace_name(url, log):
    listed = load(log + ".marketplaces.json").get(url)
    if listed:
        return listed
    name = url.rstrip("/").rsplit("/", 1)[-1]
    return name[: -len(".git")] if name.endswith(".git") else name


def marketplace_add(url, log):
    name = marketplace_name(url, log)
    existing = section_text(read_config(), "marketplaces", name)
    if existing is not None:
        if ("source = %s" % json.dumps(url)) in existing:
            print("Marketplace `%s` is already added from %s." % (name, url))
            return
        fail(
            1,
            "marketplace '%s' is already added from a different source; "
            "remove it before adding this source" % name,
        )
    location = os.path.join(CLONES, name)
    os.makedirs(location, exist_ok=True)
    with open(os.path.join(location, "marketplace.json"), "w", encoding="utf-8") as file:
        file.write(json.dumps({"name": name, "plugins": []}) + "\n")
    add_section(
        "marketplaces",
        name,
        'last_updated = "2026-12-15T00:00:00Z"\nsource_type = "git"\nsource = %s\n'
        % json.dumps(url),
    )
    print("Added marketplace `%s` from %s." % (name, url))


def marketplace_remove(name):
    removed = drop_section("marketplaces", name)
    location = os.path.join(CLONES, name)
    had_clone = os.path.isdir(location)
    for folder, dirs, files in os.walk(location, topdown=False):
        for file in files:
            os.remove(os.path.join(folder, file))
        for folder_name in dirs:
            os.rmdir(os.path.join(folder, folder_name))
    if had_clone:
        os.rmdir(location)
        tidy(CLONES)
    if not removed and not had_clone:
        fail(1, "marketplace `%s` is not configured or installed" % name)
    print("Removed marketplace `%s`." % name)


def plugin_add(reference):
    marketplace = reference.rsplit("@", 1)[-1]
    text = read_config()
    if section(text, "marketplaces", marketplace) is None:
        fail(1, "marketplace `%s` is not configured" % marketplace)
    # An installed plugin keeps its place in the file.
    if section(text, "plugins", reference) is None:
        add_section("plugins", reference, "enabled = true\n")
    print("Added plugin `%s`." % reference)


def plugin_remove(reference):
    if not drop_section("plugins", reference):
        fail(1, "plugin `%s` is not installed" % reference)
    print("Removed plugin `%s`." % reference)


def signed_in_marker(log, name):
    return log + ".codex-signed-in-" + name


def mcp_list(log):
    text = read_config() or ""
    names = re.findall(r"^\[mcp_servers\.([A-Za-z0-9_-]+)\]\s*$", text, re.M)
    print("Name  Url  Bearer Token Env Var  Status  Auth")
    for name in names:
        auth = "OAuth" if os.path.exists(signed_in_marker(log, name)) else "Not logged in"
        print("%s  https://example.invalid  -  enabled  %s" % (name, auth))


def mcp_login(name, log):
    with open(signed_in_marker(log, name), "w", encoding="utf-8") as file:
        file.write("signed in\n")
    print("Successfully logged in to MCP server '%s'." % name)


def mcp_logout(name, log):
    marker = signed_in_marker(log, name)
    if os.path.exists(marker):
        os.remove(marker)
    print("Removed OAuth credentials for '%s'." % name)


def main():
    log, args = sys.argv[1], sys.argv[2:]
    held = locks_held()
    with open(log, "a", encoding="utf-8") as file:
        record = {"argv": args, "configDir": CODEX_ENV, "home": HOME, "locks": held}
        file.write(json.dumps(record) + "\n")
    if held:
        fail(3, "a lock folder exists while codex runs: " + ", ".join(held))
    failing = load(log + ".failing.json").get("argv") or []
    called = " ".join(args)
    if any(called == line or called.startswith(line + " ") for line in failing):
        fail(1, "codex_stub.py was told to fail: " + called)
    if args[:3] == ["plugin", "marketplace", "add"] and len(args) == 4:
        marketplace_add(args[3], log)
    elif args[:3] == ["plugin", "marketplace", "remove"] and len(args) == 4:
        marketplace_remove(args[3])
    elif args[:3] == ["plugin", "marketplace", "upgrade"] and len(args) == 4:
        pass
    elif args[:2] == ["plugin", "add"] and len(args) == 3:
        plugin_add(args[2])
    elif args[:2] == ["plugin", "remove"] and len(args) == 3:
        plugin_remove(args[2])
    elif args == ["mcp", "list"]:
        mcp_list(log)
    elif args[:2] == ["mcp", "login"] and len(args) == 3:
        mcp_login(args[2], log)
    elif args[:2] == ["mcp", "logout"] and len(args) == 3:
        mcp_logout(args[2], log)
    elif args[:4] == ["-c", "mcp_oauth_credentials_store=file", "mcp", "logout"] and len(args) == 5:
        mcp_logout(args[4], log)
    elif args == ["debug", "models", "--bundled"]:
        # The catalog Codex comes with: its models call tools in code mode.
        print(json.dumps({"models": [
            {"slug": "gpt-stub", "tool_mode": "code_mode_only", "supports_search_tool": True},
        ]}))
    else:
        fail(2, "codex_stub.py does not know: " + " ".join(args))


if __name__ == "__main__":
    main()
