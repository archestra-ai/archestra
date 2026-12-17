#!/bin/sh
# A stand-in for `claude` in the clean-image check (run.sh): the shell and
# jq form of ../fixtures/claude_stub.py, for an image that has no Python.
#
#     claude-stand-in.sh <log file> <arguments of claude...>
#
# in-image.sh starts it through a `claude` shim. It writes one line per call
# (the arguments, joined by spaces) to the log file, and changes the files
# the way Claude Code does for:
#
#     plugin marketplace add --scope user <url>
#     plugin marketplace remove --scope user <name>
#     plugin install <plugin>@<marketplace>
#     plugin uninstall <plugin>@<marketplace>
#
# It accepts `plugin marketplace update <name>` and
# `plugin update -y <plugin>@<marketplace>` and changes nothing for them. Any
# other arguments are an error (exit 2). It refuses to run (exit 3) while a
# lock folder of one of Claude Code's files exists: archestra must not hold a
# lock while a command of the app runs. It never touches the network, so it
# cannot read the name a marketplace gives itself: the check lists the names
# by URL in `<log file>.marketplaces.json`.
# shellcheck disable=SC2016 # `$name` in single quotes is a jq variable.
set -eu

log=$1
shift
printf '%s\n' "$*" >>"$log"

if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then
  config_dir=$CLAUDE_CONFIG_DIR
  config_home=$CLAUDE_CONFIG_DIR
else
  config_dir=$HOME/.claude
  config_home=$HOME
fi
settings=$config_dir/settings.json
claude_json=$config_home/.claude.json
plugins=$config_dir/plugins
known=$plugins/known_marketplaces.json
installed=$plugins/installed_plugins.json
marketplaces=$plugins/marketplaces

# Removes `.[$key][$name]`, and `.[$key]` when it is left empty.
DROP='def drop($key; $name):
  if (.[$key] | type) == "object" and (.[$key] | has($name))
  then del(.[$key][$name]) | if .[$key] == {} then del(.[$key]) else . end
  else . end;'

fail() {
  code=$1
  shift
  printf '%s\n' "$*" >&2
  exit "$code"
}

# The JSON of a file; {} when it is missing or empty.
load() {
  if [ -s "$1" ]; then cat "$1"; else echo '{}'; fi
}

# Removes empty folders from $1 up to the config folder.
tidy() {
  folder=$1
  while [ "$folder" != "$config_dir" ]; do
    case $folder in "$config_dir"/*) ;; *) return 0 ;; esac
    rmdir "$folder" 2>/dev/null || return 0
    folder=$(dirname "$folder")
  done
}

# edit <file> <keep|drop> <jq filter> [jq options...]: writes the result as
# Claude Code does (two spaces, a final newline). With `drop`, an empty
# result removes the file of the plugin folder.
edit() {
  file=$1
  empty=$2
  filter=$3
  shift 3
  new=$(load "$file" | jq "$@" "$DROP $filter")
  if [ "$new" = "{}" ] && [ "$empty" = drop ]; then
    rm -f "$file"
    tidy "$(dirname "$file")"
    return 0
  fi
  mkdir -p "$(dirname "$file")"
  printf '%s\n' "$new" >"$file.stand-in-tmp"
  mv "$file.stand-in-tmp" "$file"
}

has() { # has <file> <jq condition> [jq options...]
  file=$1
  condition=$2
  shift 2
  [ "$(load "$file" | jq "$@" "$condition")" = true ]
}

marketplace_name() {
  name=$(load "$log.marketplaces.json" | jq -r --arg url "$1" '.[$url] // empty')
  if [ -z "$name" ]; then
    name=${1%/}
    name=${name##*/}
    name=${name%.git}
  fi
  printf '%s' "$name"
}

marketplace_add() {
  url=$1
  name=$(marketplace_name "$url")
  location=$marketplaces/$name
  echo "Adding the marketplace from $url"
  edit "$settings" keep '.extraKnownMarketplaces[$name].source = {source: "git", url: $url}' \
    --arg name "$name" --arg url "$url"
  edit "$known" drop '.[$name] = {source: {source: "git", url: $url},
      installLocation: $location, lastUpdated: "2026-12-09T00:00:00.000Z"}' \
    --arg name "$name" --arg url "$url" --arg location "$location"
  mkdir -p "$location/.claude-plugin"
  jq -cn --arg name "$name" '{name: $name, plugins: []}' >"$location/.claude-plugin/marketplace.json"
  echo "Successfully added marketplace: $name"
}

marketplace_remove() {
  name=$1
  if ! has "$settings" '(.extraKnownMarketplaces | type) == "object" and (.extraKnownMarketplaces | has($name))' --arg name "$name" &&
    ! has "$known" 'has($name)' --arg name "$name"; then
    fail 1 "Marketplace '$name' not found"
  fi
  # The plugins installed from the marketplace go with it, as in Claude Code.
  gone=$(load "$installed" | jq -c --arg suffix "@$name" '[(.plugins // {}) | keys[] | select(endswith($suffix))]')
  if [ "$gone" != "[]" ]; then
    edit "$installed" drop 'reduce $gone[] as $ref (.; drop("plugins"; $ref)) | if has("plugins") then . else {} end' \
      --argjson gone "$gone"
  fi
  edit "$settings" keep 'drop("extraKnownMarketplaces"; $name) | reduce $gone[] as $ref (.; drop("enabledPlugins"; $ref))' \
    --arg name "$name" --argjson gone "$gone"
  edit "$known" drop 'del(.[$name])' --arg name "$name"
  rm -rf "${marketplaces:?}/$name"
  tidy "$marketplaces"
  echo "Successfully removed marketplace: $name"
}

plugin_install() {
  ref=$1
  if ! has "$known" 'has($marketplace)' --arg marketplace "${ref##*@}"; then
    fail 1 "Plugin '$ref' not found in any marketplace"
  fi
  edit "$installed" drop '.version //= 2 | .plugins[$ref] = [{scope: "user", version: "1.0.0", installPath: $cache}]' \
    --arg ref "$ref" --arg cache "$plugins/cache"
  edit "$settings" keep '.enabledPlugins[$ref] = true' --arg ref "$ref"
  echo "Successfully installed plugin: $ref"
}

plugin_uninstall() {
  ref=$1
  if ! has "$installed" '(.plugins | type) == "object" and (.plugins | has($ref))' --arg ref "$ref"; then
    fail 1 "Plugin '$ref' is not installed"
  fi
  edit "$installed" drop 'drop("plugins"; $ref) | if has("plugins") then . else {} end' --arg ref "$ref"
  edit "$settings" keep 'drop("enabledPlugins"; $ref)' --arg ref "$ref"
  echo "Successfully uninstalled plugin: $ref"
}

held=
for file in "$settings" "$claude_json" "$known" "$installed"; do
  for suffix in .lock .archestra-lock; do
    if [ -d "$file$suffix" ]; then held="$held $file$suffix"; fi
  done
done
if [ -d "$config_dir" ]; then
  held="$held $(find "$config_dir" -type d \( -name '*.lock' -o -name '*.archestra-lock' \) | tr '\n' ' ')"
fi
case $held in *[![:space:]]*) fail 3 "a lock folder exists while claude runs:$held" ;; esac

if [ $# -eq 6 ] && [ "$1 $2 $3 $4 $5" = "plugin marketplace add --scope user" ]; then
  marketplace_add "$6"
elif [ $# -eq 6 ] && [ "$1 $2 $3 $4 $5" = "plugin marketplace remove --scope user" ]; then
  marketplace_remove "$6"
elif [ $# -eq 3 ] && [ "$1 $2" = "plugin install" ]; then
  plugin_install "$3"
elif [ $# -eq 3 ] && [ "$1 $2" = "plugin uninstall" ]; then
  plugin_uninstall "$3"
elif [ $# -eq 4 ] && [ "$1 $2 $3" = "plugin marketplace update" ]; then
  :
elif [ $# -eq 4 ] && [ "$1 $2 $3" = "plugin update -y" ]; then
  :
else
  fail 2 "claude-stand-in.sh does not know: $*"
fi
