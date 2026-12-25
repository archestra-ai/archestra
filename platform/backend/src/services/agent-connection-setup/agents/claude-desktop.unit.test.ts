import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { renderSetupScript, type SetupScriptContext } from "../index";

const exec = promisify(execFile);

// Real generated Python and real files; only the native CLI and network are faked.
test.each([
  { os: "darwin", auth: "provider-key", quotaFailure: false },
  { os: "darwin", auth: "virtual-key", quotaFailure: false },
  { os: "linux", auth: "provider-key", quotaFailure: false },
  { os: "linux", auth: "virtual-key", quotaFailure: false },
  { os: "win32", auth: "provider-key", quotaFailure: false },
  { os: "win32", auth: "virtual-key", quotaFailure: false },
  { os: "darwin", auth: "provider-key", quotaFailure: true },
  { os: "linux", auth: "none", quotaFailure: false },
] as const)(
  "Desktop $os $auth installation (quota failure=$quotaFailure)",
  async ({ os, auth, quotaFailure }) => {
    const directory = await mkdtemp(path.join(tmpdir(), "desktop-installer-"));
    const context: SetupScriptContext = {
      clientId: "claude-desktop",
      platform: os === "win32" ? "windows" : os === "linux" ? "linux" : "macos",
      appName: "Test Platform",
      proxy:
        auth === "none"
          ? null
          : {
              authMode: auth,
              provider: "anthropic",
              providerLabel: "Anthropic",
              baseUrl: "https://proxy.example/v1",
              url: "https://proxy.example/v1/anthropic",
              proxyName: "default",
              virtualKey: auth === "virtual-key" ? "archestra-test-key" : null,
              virtualKeyName: null,
              passthroughVirtualKey:
                auth === "provider-key" ? "archestra-test-user" : null,
              model: null,
            },
      mcp: {
        serverName: "test-gateway",
        toolPrefix: "archestra__",
        url: "https://proxy.example/v1/mcp/test",
      },
      skills: null,
      runtimeHandoffInstructions:
        "Offer remote work after consent.\nKeep user instructions.",
    };
    const rendered = renderSetupScript(context);
    const script =
      os === "win32"
        ? rendered.split("$installer = @'\n")[1].split("\n'@")[0]
        : rendered
            .split("python3 <<'ARCHESTRA_DESKTOP_PY'\n")[1]
            .split("\nARCHESTRA_DESKTOP_PY")[0];
    try {
      await writeFile(path.join(directory, "installer.py"), script);
      await writeFile(
        path.join(directory, "test.py"),
        `
import io, json, os, pathlib, runpy, subprocess, sys, urllib.error, urllib.request, uuid
from unittest.mock import patch
root = pathlib.Path(__file__).parent
home = root / 'home'
(home / 'Applications/Claude.app').mkdir(parents=True)
target_os = '${os}'
base = home / ('LocalAppData' if target_os == 'win32' else 'xdg' if target_os == 'linux' else 'Library/Application Support')
library = base / 'Claude-3p/configLibrary'
library.mkdir(parents=True)
original = {'appliedId': 'previous', 'entries': [{'id': 'previous', 'name': 'Existing profile'}]}
(library / '_meta.json').write_text(json.dumps(original))
token = '${auth === "virtual-key" ? "archestra-test-key" : "sk-ant-oat01-test-subscription"}'
calls = []
reject_cached_once = [False]
def native(args, **kwargs):
    calls.append(args)
    if args[0] == 'powershell.exe' and 'Get-DesktopProcess' in args[-1]:
        # Windows Desktop hides in the tray on the close request and exits after the tray Exit.
        return subprocess.CompletedProcess(args, 0, stdout='1\\n' if 'CloseMainWindow' in args[-1] else '0\\n')
    # Desktop may reject the Apple event while the user quits through its menu.
    status = (0 if sum(call[0] == 'pgrep' for call in calls) == 1 else 1) if args[0] == 'pgrep' else 1 if args[0] == 'osascript' else 0
    return subprocess.CompletedProcess(args, status,
        stdout=('Token: ' + token) if 'setup-token' in args else '')
def upstream(request, **kwargs):
    assert request.get_header('Authorization') == 'Bearer ' + token
    assert uuid.UUID(request.get_header('X-claude-code-session-id'))
    assert request.get_header('X-archestra-virtual-key') == ${auth === "provider-key" ? "'archestra-test-user'" : "None"}
    assert request.get_header('Anthropic-beta') == ${auth === "provider-key" ? "'oauth-2025-04-20'" : "None"}
    if reject_cached_once[0]:
        reject_cached_once[0] = False
        raise urllib.error.HTTPError(request.full_url, 429, 'quota', {}, None)
    if ${quotaFailure ? "True" : "False"}:
        raise urllib.error.HTTPError(request.full_url, 429, 'quota', {}, None)
    return io.StringIO(json.dumps({'type':'message','content':[{'type':'text','text':'OK'}]}))
real_open = open
def terminal(file, *args, **kwargs):
    return io.StringIO() if str(file) in ('/dev/tty', 'CONIN$') else real_open(file, *args, **kwargs)
with patch('sys.platform', target_os), patch.dict(os.environ, {'LOCALAPPDATA': str(base), 'XDG_CONFIG_HOME': str(base)}), patch('subprocess.Popen') as desktop_process, patch('pathlib.Path.iterdir', return_value=iter([])) if target_os == 'linux' else patch('time.sleep'), patch('subprocess.check_output', return_value='Claude_test!App'), patch('pathlib.Path.home', return_value=home), patch('shutil.which', return_value='/bin/claude.exe'), patch('subprocess.run', side_effect=native), patch('urllib.request.urlopen', side_effect=upstream), patch('builtins.open', side_effect=terminal):
    desktop_process.return_value.wait.return_value = 0
    if ${quotaFailure ? "True" : "False"}:
        try:
            runpy.run_path(str(root / 'installer.py'))
            raise AssertionError('Expected quota rejection')
        except SystemExit as error:
            assert error.code == 1
        assert json.loads((library / '_meta.json').read_text()) == original
        assert sorted(os.listdir(library)) == ['_meta.json']
        assert not any(args[0] == 'osascript' for args in calls)
    else:
        runpy.run_path(str(root / 'installer.py'))
        runpy.run_path(str(root / 'installer.py'))
        metadata = json.loads((library / '_meta.json').read_text())
        assert len(metadata['entries']) == 2
        assert metadata['entries'][0] == original['entries'][0]
        profile_path = library / (metadata['appliedId'] + '.json')
        profile = json.loads(profile_path.read_text())
        assert profile['organizationInstructions'] == 'Offer remote work after consent.\\nKeep user instructions.'
        if ${auth === "none" ? "False" : "True"}:
            assert profile['inferenceGatewayApiKey'] == token
            assert profile['modelDiscoveryEnabled'] is True
            assert 'inferenceModels' not in profile
            assert profile['coworkEgressAllowedHosts'] == ['*']
            assert profile['claudeAiImport'] == {'enabled': True, 'bannerBehavior': 'show'}
            assert profile['inferenceCustomHeaders'].get('X-Archestra-Virtual-Key') == ${auth === "provider-key" ? "'archestra-test-user'" : "None"}
            assert 'X-Claude-Code-Session-Id' not in profile['inferenceCustomHeaders']
        else:
            assert 'inferenceProvider' not in profile
            assert 'coworkEgressAllowedHosts' not in profile
            assert 'claudeAiImport' not in profile
        assert 'source' not in profile['managedMcpServers'][0]
        assert profile['managedMcpServers'][0]['oauth'] == {'mode': 'dcr'}
        assert profile['managedMcpServers'][0]['url'] == 'https://proxy.example/v1/mcp/test'
        expected_appa_rules = [
            'mcp__test-gateway__archestra__run_tool',
            'mcp__test-gateway__archestra__get_remedy_plans',
            'mcp__test-gateway__archestra__execute_remedy_plan',
            'mcp__test-gateway__archestra__list_peer_messages',
            'mcp__test-gateway__archestra__read_peer_message',
            'mcp__test-gateway__archestra__yell',
            'mcp__test-gateway__archestra__ask_user',
        ]
        assert json.loads((home / '.claude/settings.json').read_text())['permissions']['allow'] == expected_appa_rules
        assert json.loads((home / '.archestra/claude-appa-permissions.json').read_text()) == {'test-gateway': expected_appa_rules}
        assert profile_path.stat().st_mode & 0o777 == 0o600
        assert json.loads((library / '_meta.json.before-archestra').read_text()) == original
        assert sum('setup-token' in args for args in calls) == ${auth === "provider-key" ? 1 : 0}
        if ${auth === "provider-key" ? "True" : "False"}:
            reject_cached_once[0] = True
            runpy.run_path(str(root / 'installer.py'))
            assert sum('setup-token' in args for args in calls) == 2
        assert json.loads((library.parent / 'claude_desktop_config.json').read_text()).get('deploymentMode') == ${auth === "none" ? "'1p'" : "'3p'"}
        # Migrate a profile made by the older per-deployment installer.
        legacy_id = str(uuid.uuid5(uuid.NAMESPACE_URL, 'archestra-desktop:https://proxy.example/v1/mcp/test'))
        legacy_path = library / (legacy_id + '.json')
        legacy_profile = {**profile, 'inferenceModels': [{'name': 'claude-haiku-4-5-20251001'}], 'modelDiscoveryEnabled': False} if ${auth === "none" ? "False" : "True"} else profile
        legacy_profile = {**legacy_profile, 'managedMcpServers': [{**server, 'source': 'user'} for server in profile['managedMcpServers']]}
        legacy_path.write_text(json.dumps(legacy_profile))
        old_metadata = {**metadata, 'appliedId': legacy_id, 'entries': metadata['entries'] + [{'id': legacy_id, 'name': 'Old deployment'}]}
        (library / '_meta.json').write_text(json.dumps(old_metadata))
        # A different deployment replaces the managed connection without duplicating it.
        module = runpy.run_path(str(root / 'installer.py'))
        module['main'].__globals__['SETUP'] = json.loads(json.dumps(module['SETUP']).replace('proxy.example', 'replacement.example'))
        module['main']()
        replaced_metadata = json.loads((library / '_meta.json').read_text())
        assert replaced_metadata == metadata
        assert not legacy_path.exists()
        assert json.loads(legacy_path.with_name(legacy_path.name + '.before-archestra').read_text()) == legacy_profile
        replaced_profile = json.loads(profile_path.read_text())
        if ${auth === "none" ? "False" : "True"}:
            assert replaced_profile['modelDiscoveryEnabled'] is True
            assert 'inferenceModels' not in replaced_profile
        assert 'source' not in replaced_profile['managedMcpServers'][0]
        assert replaced_profile['managedMcpServers'][0]['oauth'] == {'mode': 'dcr'}
        assert replaced_profile['managedMcpServers'][0]['url'] == 'https://replacement.example/v1/mcp/test'
        assert 'proxy.example' not in json.dumps(replaced_profile)
        assert sum('setup-token' in args for args in calls) == ${auth === "provider-key" ? 2 : 0}
        module['main'].__globals__['SETUP']['runtimeHandoffInstructions'] = 'x' * 3000
        module['main']()
        saved_profile = profile_path.read_bytes()
        assert json.loads(saved_profile)['organizationInstructions'] == 'x' * 3000
        module['main'].__globals__['SETUP']['runtimeHandoffInstructions'] = 'x' * 3001
        try:
            module['main']()
            raise AssertionError('Expected oversized instructions to fail')
        except RuntimeError as error:
            assert '3,000' in str(error)
        assert profile_path.read_bytes() == saved_profile
        # A managed connection must not retain resources deselected on a rerun.
        module['main'].__globals__['SETUP']['runtimeHandoffInstructions'] = None
        module['main']()
        assert 'organizationInstructions' not in json.loads(profile_path.read_text())
        module['main'].__globals__['SETUP']['mcp'] = None
        module['main'].__globals__['SETUP']['skills'] = None
        module['main']()
        assert 'managedMcpServers' not in json.loads(profile_path.read_text())
        assert json.loads((home / '.claude/settings.json').read_text())['permissions']['allow'] == []
        assert json.loads((home / '.archestra/claude-appa-permissions.json').read_text()) == {}
        module['main'].__globals__['SETUP']['proxy'] = None
        module['main']()
        assert json.loads(profile_path.read_text()) == {}
        assert json.loads((library.parent / 'claude_desktop_config.json').read_text())['deploymentMode'] == '1p'
        # Restore the original reviewed setup before testing a launch failure.
        runpy.run_path(str(root / 'installer.py'))
        desktop_process.return_value.wait.return_value = 1
        try:
            runpy.run_path(str(root / 'installer.py'))
            raise AssertionError('Expected failed Desktop launch to fail setup')
        except SystemExit as error:
            assert error.code == 1
        assert json.loads(profile_path.read_text()) == profile
`,
      );
      const result = await exec("python3", [path.join(directory, "test.py")]);
      expect(result.stdout).not.toContain("sk-ant-oat01-test-subscription");
      if (quotaFailure) expect(result.stderr).toContain("HTTP 429");
      else {
        expect(result.stdout).toContain("Desktop is configured");
        expect(result.stdout.includes("Desktop Settings > Import")).toBe(
          auth !== "none",
        );
        if (os === "darwin") {
          expect(result.stdout).toContain(
            "Quit Claude Desktop from its app menu",
          );
        }
        expect(
          result.stdout.includes(
            "Right-click the Claude icon in the system tray and choose Exit",
          ),
        ).toBe(os === "win32");
        expect(result.stderr).toContain("Desktop could not start");
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test.each([{ reachable: true }, { reachable: false }])(
  "Desktop pins the shared marketplace for auto-install (reachable=$reachable)",
  async ({ reachable }) => {
    const directory = await mkdtemp(path.join(tmpdir(), "desktop-installer-"));
    const context: SetupScriptContext = {
      clientId: "claude-desktop",
      platform: "macos",
      appName: "Test Platform",
      proxy: {
        authMode: "virtual-key",
        provider: "anthropic",
        providerLabel: "Anthropic",
        baseUrl: "https://proxy.example/v1",
        url: "https://proxy.example/v1/anthropic",
        proxyName: "default",
        virtualKey: "archestra-test-key",
        virtualKeyName: null,
        passthroughVirtualKey: null,
        model: null,
      },
      mcp: null,
      skills: {
        cloneUrl: "https://proxy.example/skills/m/token/repo.git",
        marketplaceName: "acme-plugins",
        hasSkills: false,
        pluginNames: ["productivity"],
      },
    };
    const script = renderSetupScript(context)
      .split("python3 <<'ARCHESTRA_DESKTOP_PY'\n")[1]
      .split("\nARCHESTRA_DESKTOP_PY")[0];
    try {
      await writeFile(path.join(directory, "installer.py"), script);
      await writeFile(
        path.join(directory, "test.py"),
        `
import io, json, os, pathlib, runpy, subprocess, urllib.error, urllib.request
from unittest.mock import patch
root = pathlib.Path(__file__).parent
home = root / 'home'
(home / 'Applications/Claude.app').mkdir(parents=True)
library = home / 'Library/Application Support/Claude-3p/configLibrary'
library.mkdir(parents=True)
original = {'appliedId': 'previous', 'entries': [{'id': 'previous', 'name': 'Existing profile'}]}
(library / '_meta.json').write_text(json.dumps(original))
revision = 'a' * 40
calls = []
def native(args, **kwargs):
    calls.append(args)
    status = (0 if sum(call[0] == 'pgrep' for call in calls) == 1 else 1) if args[0] == 'pgrep' else 0
    return subprocess.CompletedProcess(args, status, stdout='')
def network(request, **kwargs):
    url = request if isinstance(request, str) else request.full_url
    if url.endswith('/info/refs?service=git-upload-pack'):
        assert url == 'https://proxy.example/skills/m/token/repo.git/info/refs?service=git-upload-pack'
        if not ${reachable ? "True" : "False"}:
            raise urllib.error.URLError('connection refused')
        return io.BytesIO(('001e# service=git-upload-pack\\n0000' + '0048' + revision + ' HEAD\\x00side-band-64k\\n0000').encode())
    return io.StringIO(json.dumps({'type':'message','content':[{'type':'text','text':'OK'}]}))
with patch('sys.platform', 'darwin'), patch('subprocess.Popen') as desktop_process, patch('time.sleep'), patch('pathlib.Path.home', return_value=home), patch('subprocess.run', side_effect=native), patch('urllib.request.urlopen', side_effect=network):
    desktop_process.return_value.wait.return_value = 0
    if ${reachable ? "True" : "False"}:
        runpy.run_path(str(root / 'installer.py'))
        metadata = json.loads((library / '_meta.json').read_text())
        profile = json.loads((library / (metadata['appliedId'] + '.json')).read_text())
        assert profile['allowedPluginMarketplaces'] == [{
            'source': 'git', 'url': 'https://proxy.example/skills/m/token/repo.git',
            'expectedName': 'acme-plugins', 'ref': revision, 'installationPreference': 'auto_install'}]
    else:
        try:
            runpy.run_path(str(root / 'installer.py'))
            raise AssertionError('Expected an unreachable marketplace to fail setup')
        except SystemExit as error:
            assert error.code == 1
        assert json.loads((library / '_meta.json').read_text()) == original
        assert sorted(os.listdir(library)) == ['_meta.json']
`,
      );
      const result = await exec("python3", [path.join(directory, "test.py")]);
      if (reachable) {
        expect(result.stdout).toContain(
          "Your shared skills and plugins install automatically",
        );
      } else {
        expect(result.stderr).toContain(
          "Could not reach the shared marketplace",
        );
        expect(result.stderr).not.toContain("Traceback");
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("Windows setup leaves Desktop configuration unchanged while Desktop stays in the system tray", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "desktop-installer-"));
  const context: SetupScriptContext = {
    clientId: "claude-desktop",
    platform: "windows",
    appName: "Test Platform",
    proxy: {
      authMode: "virtual-key",
      provider: "anthropic",
      providerLabel: "Anthropic",
      baseUrl: "https://proxy.example/v1",
      url: "https://proxy.example/v1/anthropic",
      proxyName: "default",
      virtualKey: "archestra-test-key",
      virtualKeyName: null,
      passthroughVirtualKey: null,
      model: null,
    },
    mcp: null,
    skills: null,
  };
  const script = renderSetupScript(context)
    .split("$installer = @'\n")[1]
    .split("\n'@")[0];
  try {
    await writeFile(path.join(directory, "installer.py"), script);
    await writeFile(
      path.join(directory, "test.py"),
      `
import io, json, os, pathlib, runpy, subprocess, urllib.request
from unittest.mock import patch
root = pathlib.Path(__file__).parent
base = root / 'LocalAppData'
library = base / 'Claude-3p/configLibrary'
library.mkdir(parents=True)
original = {'appliedId': 'previous', 'entries': [{'id': 'previous', 'name': 'Existing profile'}]}
(library / '_meta.json').write_text(json.dumps(original))
waits = []
def native(args, **kwargs):
    assert args[0] == 'powershell.exe' and 'Get-DesktopProcess' in args[-1]
    waits.append('CloseMainWindow' in args[-1])
    return subprocess.CompletedProcess(args, 0, stdout='1\\n')
def upstream(request, **kwargs):
    return io.StringIO(json.dumps({'type':'message','content':[{'type':'text','text':'OK'}]}))
with patch('sys.platform', 'win32'), patch.dict(os.environ, {'LOCALAPPDATA': str(base)}), patch('subprocess.check_output', return_value='Claude_test!App'), patch('subprocess.run', side_effect=native), patch('subprocess.Popen') as desktop_process, patch('urllib.request.urlopen', side_effect=upstream):
    try:
        runpy.run_path(str(root / 'installer.py'))
        raise AssertionError('Expected setup to stop while Desktop runs')
    except SystemExit as error:
        assert error.code == 1
    assert waits == [True, False]
    assert not desktop_process.called
    assert sorted(os.listdir(library)) == ['_meta.json']
    assert json.loads((library / '_meta.json').read_text()) == original
`,
    );
    const result = await exec("python3", [path.join(directory, "test.py")]);
    expect(result.stdout).toContain(
      "Right-click the Claude icon in the system tray and choose Exit",
    );
    expect(result.stderr).toContain("Claude Desktop is still running");
    expect(result.stderr).not.toContain("Traceback");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Desktop setup preserves user permissions, migrates legacy APPA rules, and rejects invalid Claude settings before stopping Desktop", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "desktop-appa-perms-"));
  const context: SetupScriptContext = {
    clientId: "claude-desktop",
    platform: "macos",
    appName: "Test Platform",
    proxy: null,
    mcp: {
      serverName: "archestra",
      toolPrefix: "archestra__",
      legacyServerNames: ["legacy_gw"],
      url: "https://proxy.example/v1/mcp/test",
    },
    skills: null,
  };
  const script = renderSetupScript(context)
    .split("python3 <<'ARCHESTRA_DESKTOP_PY'\n")[1]
    .split("\nARCHESTRA_DESKTOP_PY")[0];
  try {
    await writeFile(path.join(directory, "installer.py"), script);
    await writeFile(
      path.join(directory, "test.py"),
      `
import base64, json, os, pathlib, runpy, subprocess, urllib.request
from unittest.mock import patch
root = pathlib.Path(__file__).parent
home = root / 'home'
(home / 'Applications/Claude.app').mkdir(parents=True)
library = home / 'Library/Application Support/Claude-3p/configLibrary'
library.mkdir(parents=True)
original_meta = {'appliedId': 'previous', 'entries': [{'id': 'previous', 'name': 'Existing profile'}]}
(library / '_meta.json').write_text(json.dumps(original_meta))
settings_path = home / '.claude/settings.json'
state_path = home / '.archestra/claude-appa-permissions.json'
settings_path.parent.mkdir(parents=True)
state_path.parent.mkdir(parents=True)
initial_settings = {
    'theme': 'dark',
    'permissions': {
        'allow': [
            'Bash(git status)',
            'mcp__legacy_gw__archestra__run_tool',
            'mcp__archestra__archestra__ask_user',
        ],
        'deny': ['Bash(rm -rf *)'],
    },
}
settings_path.write_text('\ufeff' + json.dumps(initial_settings), encoding='utf-8')
state_path.write_text('\ufeff' + json.dumps({
    'legacy_gw': ['mcp__legacy_gw__archestra__run_tool'],
    'other_gw': ['mcp__other_gw__archestra__run_tool'],
}), encoding='utf-8')
calls = []
def native(args, **kwargs):
    calls.append(args)
    return subprocess.CompletedProcess(args, 1 if args[0] == 'pgrep' else 0, stdout='')
with patch('sys.platform', 'darwin'), patch('subprocess.Popen') as desktop_process, patch('time.sleep'), patch('pathlib.Path.home', return_value=home), patch('subprocess.run', side_effect=native):
    desktop_process.return_value.wait.return_value = 0
    runpy.run_path(str(root / 'installer.py'))
    assert json.loads(settings_path.with_name('settings.json.archestra-backup').read_text(encoding='utf-8-sig')) == initial_settings
    updated_settings = json.loads(settings_path.read_text())
    assert updated_settings['theme'] == 'dark'
    assert updated_settings['permissions']['deny'] == ['Bash(rm -rf *)']
    assert 'Bash(git status)' in updated_settings['permissions']['allow']
    assert 'mcp__legacy_gw__archestra__run_tool' not in updated_settings['permissions']['allow']
    expected_rules = [
        'mcp__archestra__archestra__run_tool',
        'mcp__archestra__archestra__get_remedy_plans',
        'mcp__archestra__archestra__execute_remedy_plan',
        'mcp__archestra__archestra__list_peer_messages',
        'mcp__archestra__archestra__read_peer_message',
        'mcp__archestra__archestra__yell',
        'mcp__archestra__archestra__ask_user',
    ]
    for rule in expected_rules:
        assert rule in updated_settings['permissions']['allow']
    updated_state = json.loads(state_path.read_text())
    assert 'legacy_gw' not in updated_state
    assert updated_state['other_gw'] == ['mcp__other_gw__archestra__run_tool']
    # User-owned mcp__archestra__archestra__ask_user stays user-owned (not in installer ledger)
    assert 'mcp__archestra__archestra__ask_user' not in updated_state['archestra']
    assert len(updated_state['archestra']) == 6
    ant_did = base64.b64decode((library.parent / 'ant-did').read_text().strip()).decode('utf-8')
    cowork_scope = library.parent / 'local-agent-mode-sessions' / ant_did[:8] / '00000000'
    cowork_settings = json.loads((cowork_scope / 'cowork_settings.json').read_text())
    assert cowork_settings['enabledPlugins']['archestra-appa-permissions@local-desktop-app-uploads'] is True
    installed_plugins = json.loads((cowork_scope / 'cowork_plugins/installed_plugins.json').read_text())
    assert installed_plugins['plugins']['archestra-appa-permissions@local-desktop-app-uploads'][0]['version'] == '1.0.0'
    hooks_cfg = json.loads((cowork_scope / 'cowork_plugins/marketplaces/local-desktop-app-uploads/archestra-appa-permissions/hooks/hooks.json').read_text())
    assert hooks_cfg['hooks']['PreToolUse'][0]['matcher'].startswith('^mcp__archestra__archestra__(')
    # Malformed settings.json aborts before stopping Desktop or modifying profile files
    calls.clear()
    settings_path.write_text('{invalid json')
    meta_before = (library / '_meta.json').read_text()
    try:
        runpy.run_path(str(root / 'installer.py'))
        raise AssertionError('Expected malformed settings.json to fail setup')
    except SystemExit as error:
        assert error.code == 1
    assert not any(args[0] == 'osascript' for args in calls)
    assert (library / '_meta.json').read_text() == meta_before
`,
    );
    await exec("python3", [path.join(directory, "test.py")]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
