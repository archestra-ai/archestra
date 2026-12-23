#!/bin/sh
# A stand-in for `codex` in the clean-image check (run.sh): the shell and
# awk form of ../fixtures/codex_stub.py, for an image that has no Python.
#
#     codex-stand-in.sh <log file> <arguments of codex...>
#
# in-image.sh starts it through a `codex` shim. It writes one line per call
# (the arguments, joined by spaces) to the log file, and changes
# `${CODEX_HOME:-~/.codex}/config.toml` the way Codex does for:
#
#     plugin marketplace add <url>        [marketplaces.<name>], and a clone
#                                         folder under `.tmp/marketplaces`
#     plugin marketplace remove <name>    both go; the plugins stay
#     plugin add <plugin>@<marketplace>   [plugins."<plugin>@<marketplace>"]
#     plugin remove <plugin>@<marketplace>
#
# Like Codex, it edits the text of `config.toml`: a section is added at the
# end, and removed with its lines, so the rest of the file stays as it was.
# It accepts `plugin marketplace upgrade <name>` and changes nothing for it,
# and `mcp logout <name>` (also after `-c mcp_oauth_credentials_store=file`),
# as a Codex that keeps no sign-in for the server. `debug models --bundled`
# prints a model list whose one model calls its tools in code mode, as the
# list Codex comes with does.
# Any other arguments are an error (exit 2). It refuses to run (exit 3) while
# a lock folder of `config.toml` exists. The check lists the names of the
# marketplaces by URL in `<log file>.marketplaces.json`.
set -eu

log=$1
shift
printf '%s\n' "$*" >>"$log"

codex_home=${CODEX_HOME:-$HOME/.codex}
config=$codex_home/config.toml
clones=$codex_home/.tmp/marketplaces

fail() {
  code=$1
  shift
  printf '%s\n' "$*" >&2
  exit "$code"
}

# The header of a table: the key bare when it can be, else quoted.
header() { # header <table> <key>
  case $2 in
    *[!A-Za-z0-9_-]*) printf '[%s."%s"]' "$1" "$2" ;;
    *) printf '[%s.%s]' "$1" "$2" ;;
  esac
}

has_section() { # has_section <header>
  [ -f "$config" ] && grep -qxF "$1" "$config"
}

# The lines of the section, header included.
section_of() { # section_of <header>
  awk -v h="$1" '$0 == h { on = 1; print; next } on && /^\[/ { on = 0 } on { print }' "$config"
}

add_section() { # add_section <header> <body>
  mkdir -p "$codex_home"
  if [ -s "$config" ]; then
    # A blank line between the last section and the new one.
    [ -z "$(tail -c 1 "$config")" ] || printf '\n' >>"$config"
    printf '\n' >>"$config"
  fi
  printf '%s\n%s' "$1" "$2" >>"$config"
}

# Removes the section and the blank line before it; a file left empty goes.
drop_section() { # drop_section <header>
  awk -v h="$1" '
    { lines[NR] = $0 }
    END {
      for (i = 1; i <= NR; i++) if (lines[i] == h) { start = i; break }
      if (!start) { for (i = 1; i <= NR; i++) print lines[i]; exit }
      end = start + 1
      while (end <= NR && lines[end] !~ /^\[/) end++
      # The blank lines of its end are its own; the last section also takes
      # the blank line before it.
      if (end > NR && start > 1 && lines[start - 1] ~ /^[ \t]*$/) start--
      n = 0
      for (i = 1; i <= NR; i++) if (i < start || i >= end) out[++n] = lines[i]
      while (n > 0 && out[n] ~ /^[ \t]*$/) n--
      for (i = 1; i <= n; i++) print out[i]
    }' "$config" >"$config.stand-in-tmp"
  if grep -q '[^[:space:]]' "$config.stand-in-tmp"; then
    mv "$config.stand-in-tmp" "$config"
  else
    rm -f "$config.stand-in-tmp" "$config"
  fi
}

# Removes empty folders from $1 up to the Codex home.
tidy() {
  folder=$1
  while [ "$folder" != "$codex_home" ]; do
    case $folder in "$codex_home"/*) ;; *) return 0 ;; esac
    rmdir "$folder" 2>/dev/null || return 0
    folder=$(dirname "$folder")
  done
}

marketplace_name() {
  name=
  if [ -s "$log.marketplaces.json" ]; then
    name=$(jq -r --arg url "$1" '.[$url] // empty' "$log.marketplaces.json")
  fi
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
  head=$(header marketplaces "$name")
  source_line=$(jq -cn --arg url "$url" '"source = " + ($url | tojson)' | jq -r .)
  if has_section "$head"; then
    if section_of "$head" | grep -qxF "$source_line"; then
      echo "Marketplace \`$name\` is already added from $url."
      return 0
    fi
    fail 1 "marketplace '$name' is already added from a different source; remove it before adding this source"
  fi
  mkdir -p "$clones/$name"
  jq -cn --arg name "$name" '{name: $name, plugins: []}' >"$clones/$name/marketplace.json"
  add_section "$head" "$(printf 'last_updated = "2026-12-15T00:00:00Z"\nsource_type = "git"\n%s\n' "$source_line")
"
  echo "Added marketplace \`$name\` from $url."
}

marketplace_remove() {
  name=$1
  head=$(header marketplaces "$name")
  removed=false
  if has_section "$head"; then
    drop_section "$head"
    removed=true
  fi
  if [ -d "$clones/$name" ]; then
    rm -rf "${clones:?}/$name"
    tidy "$clones"
    removed=true
  fi
  [ "$removed" = true ] || fail 1 "marketplace \`$name\` is not configured or installed"
  echo "Removed marketplace \`$name\`."
}

plugin_add() {
  ref=$1
  has_section "$(header marketplaces "${ref##*@}")" || fail 1 "marketplace \`${ref##*@}\` is not configured"
  head=$(header plugins "$ref")
  # An installed plugin keeps its place in the file.
  has_section "$head" || add_section "$head" 'enabled = true
'
  echo "Added plugin \`$ref\`."
}

plugin_remove() {
  ref=$1
  head=$(header plugins "$ref")
  has_section "$head" || fail 1 "plugin \`$ref\` is not installed"
  drop_section "$head"
  echo "Removed plugin \`$ref\`."
}

for suffix in .lock .archestra-lock; do
  if [ -d "$config$suffix" ]; then fail 3 "a lock folder exists while codex runs: $config$suffix"; fi
done

if [ $# -eq 4 ] && [ "$1 $2 $3" = "plugin marketplace add" ]; then
  marketplace_add "$4"
elif [ $# -eq 4 ] && [ "$1 $2 $3" = "plugin marketplace remove" ]; then
  marketplace_remove "$4"
elif [ $# -eq 4 ] && [ "$1 $2 $3" = "plugin marketplace upgrade" ]; then
  :
elif [ $# -eq 3 ] && [ "$1 $2" = "plugin add" ]; then
  plugin_add "$3"
elif [ $# -eq 3 ] && [ "$1 $2" = "plugin remove" ]; then
  plugin_remove "$3"
elif [ $# -eq 3 ] && [ "$1 $2" = "mcp logout" ]; then
  echo "No OAuth credentials stored for '$3'."
elif [ $# -eq 5 ] && [ "$1 $2 $3 $4" = "-c mcp_oauth_credentials_store=file mcp logout" ]; then
  echo "No OAuth credentials stored for '$5'."
elif [ $# -eq 3 ] && [ "$*" = "debug models --bundled" ]; then
  echo '{"models": [{"slug": "gpt-stub", "tool_mode": "code_mode_only", "supports_search_tool": true}]}'
else
  fail 2 "codex-stand-in.sh does not know: $*"
fi
