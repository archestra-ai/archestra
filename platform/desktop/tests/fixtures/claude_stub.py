"""A stand-in for `claude` in the tests of `archestra connect`.

    claude_stub.py <log file> <arguments of claude...>

The tests start it through a `claude` shim (a shell script, or `claude.cmd`
on Windows). It writes one JSON line per call to the log file, and changes
the files the way Claude Code does for:

    plugin marketplace add --scope user <url>
    plugin marketplace remove --scope user <name>
    plugin install <plugin>@<marketplace>
    plugin uninstall <plugin>@<marketplace>
    mcp add --scope user|local --transport http <name> <url>
    mcp remove --scope user|local <name>

The `mcp` commands are for the installer scripts of earlier versions, which
the backend runs with this stand-in to write the fixtures of such setups
(`tests/fixtures/legacy`). The local scope is the current folder's project.

The sign-in to an MCP server, as Claude Code 2.1.340 prints it, with no
browser and no network:

    mcp get <name>      "Status: ! Needs authentication", or "Status: ✔
                        Connected" once a sign-in of the stand-in was done
                        (it keeps that beside the log file, not in the home
                        folder: the tests compare the home folder)
    mcp login <name>    signs in at once; with `CLAUDE_STUB_LOGIN=fail` it
                        fails as Claude Code does with no terminal; with
                        `CLAUDE_STUB_LOGIN=wait` it writes its process id to
                        `<log file>.login.pid` and waits (a test ends it).
                        It says whether its input is a terminal.
    mcp logout <name>   signs out at once, with no terminal: "mcp get" then
                        says "Needs authentication" again. As in Claude
                        Code, it finds the sign-in by the server in
                        `.claude.json`: with no such server it fails
                        ("No MCP server found with name: <name>", exit 1).

It accepts the commands that bring a marketplace up to date, and changes
nothing for them:

    plugin marketplace update <name>
    plugin update -y <plugin>@<marketplace>

Any other arguments are an error (exit 2), unless the test set
`CLAUDE_STUB_SESSION_EXIT`: then arguments that do not start with `plugin`
are a session of Claude Code, which ends at once with that status.

It refuses to run (exit 3) while a lock folder of one of Claude Code's files
exists: archestra must not hold a lock while a command of the app runs.
A call fails (exit 1, nothing changed) when its arguments start with a line
that the test listed in `<log file>.failing.json`, as
`{"argv": ["plugin install acme-tools@acme-skills"]}`.
It never touches the network. So it cannot read the name a marketplace gives
itself in its repository: a test lists the names by URL in
`<log file>.marketplaces.json`. A URL that is not listed gets its last part
as the name.
"""

import json
import os
import sys

HOME = os.environ.get("USERPROFILE" if os.name == "nt" else "HOME") or ""
CONFIG_ENV = os.environ.get("CLAUDE_CONFIG_DIR") or None
CONFIG_DIR = CONFIG_ENV or os.path.join(HOME, ".claude")
CONFIG_HOME = CONFIG_ENV or HOME
SETTINGS = os.path.join(CONFIG_DIR, "settings.json")
CLAUDE_JSON = os.path.join(CONFIG_HOME, ".claude.json")
PLUGINS = os.path.join(CONFIG_DIR, "plugins")
KNOWN = os.path.join(PLUGINS, "known_marketplaces.json")
INSTALLED = os.path.join(PLUGINS, "installed_plugins.json")
MARKETPLACES = os.path.join(PLUGINS, "marketplaces")


def fail(code, message):
    sys.stderr.write(message + "\n")
    sys.exit(code)


def locks_held():
    """The lock folders of Claude Code's files that exist now."""
    found = []
    for path in (SETTINGS, CLAUDE_JSON, KNOWN, INSTALLED):
        for suffix in (".lock", ".archestra-lock"):
            if os.path.isdir(path + suffix):
                found.append(path + suffix)
    for folder, dirs, _ in os.walk(CONFIG_DIR):
        for name in dirs:
            if name.endswith(".lock") or name.endswith(".archestra-lock"):
                found.append(os.path.join(folder, name))
    return sorted(set(found))


def load(path):
    try:
        with open(path, encoding="utf-8") as file:
            text = file.read()
    except FileNotFoundError:
        return {}
    return json.loads(text) if text.strip() else {}


def tidy(folder):
    """Removes empty folders from `folder` up to the config folder."""
    stop = os.path.abspath(CONFIG_DIR)
    folder = os.path.abspath(folder)
    while folder.startswith(stop) and folder != stop:
        try:
            os.rmdir(folder)
        except OSError:
            return
        folder = os.path.dirname(folder)


def save(path, data, keep_empty=False):
    """Writes `data` as Claude Code does: two spaces, a final newline. An
    empty file of the plugin folder is removed."""
    if not data and not keep_empty:
        if os.path.exists(path):
            os.remove(path)
        tidy(os.path.dirname(path))
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temporary = path + ".stub-tmp"
    with open(temporary, "w", encoding="utf-8", newline="\n") as file:
        file.write(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
    os.replace(temporary, path)


def drop(data, key, name):
    """Removes `data[key][name]`, and `data[key]` when it is left empty."""
    entries = data.get(key)
    if isinstance(entries, dict) and name in entries:
        del entries[name]
        if not entries:
            del data[key]
        return True
    return False


def marketplace_name(url, log):
    """The name the marketplace at `url` gives itself."""
    listed = load(log + ".marketplaces.json").get(url)
    if listed:
        return listed
    name = url.rstrip("/").rsplit("/", 1)[-1]
    return name[: -len(".git")] if name.endswith(".git") else name


def marketplace_add(url, log):
    name = marketplace_name(url, log)
    print("Adding the marketplace from " + url)
    settings = load(SETTINGS)
    entry = settings.setdefault("extraKnownMarketplaces", {}).setdefault(name, {})
    entry["source"] = {"source": "git", "url": url}
    save(SETTINGS, settings, keep_empty=True)
    known = load(KNOWN)
    location = os.path.join(MARKETPLACES, name)
    known[name] = {
        "source": {"source": "git", "url": url},
        "installLocation": location,
        "lastUpdated": "2026-12-09T00:00:00.000Z",
    }
    save(KNOWN, known)
    os.makedirs(os.path.join(location, ".claude-plugin"), exist_ok=True)
    with open(
        os.path.join(location, ".claude-plugin", "marketplace.json"), "w", encoding="utf-8"
    ) as file:
        file.write(json.dumps({"name": name, "plugins": []}) + "\n")
    print("Successfully added marketplace: " + name)


def marketplace_remove(name):
    settings = load(SETTINGS)
    known = load(KNOWN)
    if not drop(settings, "extraKnownMarketplaces", name) and name not in known:
        fail(1, "Marketplace '%s' not found" % name)
    # The plugins installed from the marketplace go with it, as in Claude Code.
    suffix = "@" + name
    installed = load(INSTALLED)
    gone = [ref for ref in installed.get("plugins", {}) if ref.endswith(suffix)]
    for reference in gone:
        drop(installed, "plugins", reference)
        drop(settings, "enabledPlugins", reference)
    if gone:
        if "plugins" not in installed:
            installed = {}
        save(INSTALLED, installed)
        print("Also uninstalled %d plugin(s) from this marketplace" % len(gone))
    save(SETTINGS, settings, keep_empty=True)
    known.pop(name, None)
    save(KNOWN, known)
    location = os.path.join(MARKETPLACES, name)
    for folder, dirs, files in os.walk(location, topdown=False):
        for file in files:
            os.remove(os.path.join(folder, file))
        for folder_name in dirs:
            os.rmdir(os.path.join(folder, folder_name))
    if os.path.isdir(location):
        os.rmdir(location)
    tidy(MARKETPLACES)
    print("Successfully removed marketplace: " + name)


def plugin_install(reference):
    marketplace = reference.rsplit("@", 1)[-1]
    if marketplace not in load(KNOWN):
        fail(1, "Plugin '%s' not found in any marketplace" % reference)
    installed = load(INSTALLED)
    installed.setdefault("version", 2)
    installed.setdefault("plugins", {})[reference] = [
        {"scope": "user", "version": "1.0.0", "installPath": os.path.join(PLUGINS, "cache")}
    ]
    save(INSTALLED, installed)
    settings = load(SETTINGS)
    settings.setdefault("enabledPlugins", {})[reference] = True
    save(SETTINGS, settings, keep_empty=True)
    print("Successfully installed plugin: " + reference)


def plugin_uninstall(reference):
    installed = load(INSTALLED)
    if not drop(installed, "plugins", reference):
        fail(1, "Plugin '%s' is not installed" % reference)
    if "plugins" not in installed:
        installed = {}
    save(INSTALLED, installed)
    settings = load(SETTINGS)
    drop(settings, "enabledPlugins", reference)
    save(SETTINGS, settings, keep_empty=True)
    print("Successfully uninstalled plugin: " + reference)


def mcp_servers(data, scope, create):
    """The server list of `scope` in `.claude.json`."""
    if scope == "user":
        return data.setdefault("mcpServers", {}) if create else data.get("mcpServers")
    projects = data.setdefault("projects", {}) if create else data.get("projects") or {}
    project = projects.setdefault(os.getcwd(), {}) if create else projects.get(os.getcwd()) or {}
    return project.setdefault("mcpServers", {}) if create else project.get("mcpServers")


def mcp_add(scope, transport, name, url):
    data = load(CLAUDE_JSON)
    mcp_servers(data, scope, True)[name] = {"type": transport, "url": url}
    save(CLAUDE_JSON, data, keep_empty=True)
    print("Added %s MCP server %s with URL: %s to %s config" % (transport.upper(), name, url, scope))


def mcp_remove(scope, name):
    data = load(CLAUDE_JSON)
    servers = mcp_servers(data, scope, False)
    if not isinstance(servers, dict) or name not in servers:
        fail(1, "No MCP server found with name: " + name)
    del servers[name]
    save(CLAUDE_JSON, data, keep_empty=True)
    print("Removed MCP server " + name)


def say(text, stream=None):
    """UTF-8 whatever the console's code page is, as Claude Code writes."""
    stream = stream or sys.stdout
    stream.buffer.write((text + "\n").encode("utf-8"))
    stream.flush()


def signed_in_marker(log, name):
    return log + ".signed-in-" + name


def mcp_get(name, log):
    status = "\u2714 Connected" if os.path.exists(signed_in_marker(log, name)) else "! Needs authentication"
    say("%s:\n  Scope: User config (available in all your projects)\n  Status: %s\n  Type: http" % (name, status))


def mcp_login(name, log):
    say('Starting authentication for "%s"\u2026' % name)
    say("In a terminal: %s" % ("yes" if sys.stdin.isatty() else "no"))
    mode = os.environ.get("CLAUDE_STUB_LOGIN") or ""
    if mode == "fail":
        say('Couldn\'t complete authentication for "%s".' % name, sys.stderr)
        sys.exit(1)
    if mode == "wait":
        with open(log + ".login.pid", "w", encoding="utf-8") as file:
            file.write(str(os.getpid()))
        import time

        time.sleep(600)
        sys.exit(1)
    with open(signed_in_marker(log, name), "w", encoding="utf-8") as file:
        file.write("signed in\n")
    say('Authenticated with "%s". Its tools are now available in Claude Code.' % name)


def mcp_logout(name, log):
    data = load(CLAUDE_JSON)
    scopes = (mcp_servers(data, "user", False), mcp_servers(data, "local", False))
    if not any(isinstance(servers, dict) and name in servers for servers in scopes):
        fail(1, "No MCP server found with name: " + name)
    marker = signed_in_marker(log, name)
    if os.path.exists(marker):
        os.remove(marker)
    say('Signed out of "%s". Run /mcp in Claude Code to sign in again.' % name)


def main():
    log, args = sys.argv[1], sys.argv[2:]
    held = locks_held()
    with open(log, "a", encoding="utf-8") as file:
        record = {"argv": args, "claudeConfigDir": CONFIG_ENV, "home": HOME, "locks": held}
        file.write(json.dumps(record) + "\n")
    if held:
        fail(3, "a lock folder exists while claude runs: " + ", ".join(held))
    failing = load(log + ".failing.json").get("argv") or []
    called = " ".join(args)
    if any(called == line or called.startswith(line + " ") for line in failing):
        fail(1, "claude_stub.py was told to fail: " + called)
    if args[:5] == ["plugin", "marketplace", "add", "--scope", "user"] and len(args) == 6:
        marketplace_add(args[5], log)
    elif args[:5] == ["plugin", "marketplace", "remove", "--scope", "user"] and len(args) == 6:
        marketplace_remove(args[5])
    elif args[:2] == ["plugin", "install"] and len(args) == 3:
        plugin_install(args[2])
    elif args[:2] == ["plugin", "uninstall"] and len(args) == 3:
        plugin_uninstall(args[2])
    elif (
        args[:2] == ["mcp", "add"]
        and len(args) == 8
        and args[2] == "--scope"
        and args[4] == "--transport"
    ):
        mcp_add(args[3], args[5], args[6], args[7])
    elif args[:3] == ["mcp", "remove", "--scope"] and len(args) == 5:
        mcp_remove(args[3], args[4])
    elif args[:2] == ["mcp", "get"] and len(args) == 3:
        mcp_get(args[2], log)
    elif args[:2] == ["mcp", "login"] and len(args) == 3:
        mcp_login(args[2], log)
    elif args[:2] == ["mcp", "logout"] and len(args) == 3:
        mcp_logout(args[2], log)
    elif args[:3] == ["plugin", "marketplace", "update"] and len(args) == 4:
        pass
    elif args[:3] == ["plugin", "update", "-y"] and len(args) == 4:
        pass
    elif args[:1] != ["plugin"] and os.environ.get("CLAUDE_STUB_SESSION_EXIT"):
        sys.exit(int(os.environ["CLAUDE_STUB_SESSION_EXIT"]))
    else:
        fail(2, "claude_stub.py does not know: " + " ".join(args))


if __name__ == "__main__":
    main()
