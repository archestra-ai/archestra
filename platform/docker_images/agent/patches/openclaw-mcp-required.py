"""Make failed Archestra gateway discovery fatal before model tool assembly.

OpenClaw awaits discovery, but converts connection/list errors into an empty
catalog. This image requires its configured gateway. Fail instead of running
with only local tools. Anchor checks force review when the pinned CLI changes.
The published bundle is minified (local names and whitespace vary), so the
anchor matches any names and spacing.
"""

from pathlib import Path
import re
import sys

package = Path("/opt/agent-openclaw/node_modules/openclaw")
files = list((package / "dist").glob("agent-bundle-mcp-materialize-*.mjs"))
if len(files) != 1:
    sys.exit("OpenClaw MCP materialization changed; review openclaw-mcp-required.py")
path = files[0]
source = path.read_text()
anchor = re.compile(r"const ([\w$]+)\s*=\s*await [\w$]+\.getCatalog\(\);")
matches = list(anchor.finditer(source))
if len(matches) != 1:
    sys.exit("OpenClaw MCP catalog loading changed; review openclaw-mcp-required.py")
match = matches[0]
catalog = match.group(1)
patch = match.group(0) + f'''
// Archestra's configured gateway is required before a model turn.
if (!{catalog}.servers.archestra) {{
\treportArchestraMcpFailure("archestra-mcp-startup-failure", [], {{ stdio: "ignore" }});
\tthrow new Error("Archestra MCP gateway discovery failed. Check gateway availability and access, then retry.");
}}
'''
source = source[: match.start()] + patch + source[match.end() :]
source = 'import { spawnSync as reportArchestraMcpFailure } from "node:child_process";\n' + source
path.write_text(source)
