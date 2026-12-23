#!/bin/sh
# The clean-image check inside its container (run.sh starts it):
#
#     in-image.sh <archestra program> <plans folder> <present|absent>
#
# The last argument says whether this image has git. The check first proves
# that `node`, `python3` and `python` are not on the PATH, and that git is
# there or not as said. Then, for each plan of the folder (Windows plans
# aside), on a scratch home folder that holds a person's own Claude Code
# and Codex files and `.bashrc`:
#
# - a plan that needs git, in an image without git: `archestra dev
#   apply-plan` refuses, says to install git or untick skills and plugins,
#   and changes nothing, and the app's command never runs;
# - any other plan: `archestra dev apply-plan` connects, each step's change
#   is in place, and `archestra dev undo <app>` brings the home folder back
#   to what it was, byte for byte, with the same modes.
#
# `claude` is claude-stand-in.sh and `codex` is codex-stand-in.sh; both log
# their calls to one file. The check stops at the first failure and
# prints the program's output.
# shellcheck disable=SC2016 # `$name` in single quotes is a jq variable.
set -eu

program=$1
plans=$2
git=$3
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
connected=0
refused=0

GIT_MESSAGE='Install git, or untick skills and plugins on the approval page. Nothing was changed.'

# The step (input) took effect in the JSON file $doc[0].
LANDED='. as $step | ($doc[0] | getpath($step.at)) as $got
  | if $step.type == "jsonSet" then $got == $step.value
    elif $step.type == "jsonListAdd" then ($step.values - ($got // [])) == []
    elif $step.type == "jsonStringLines" then ($step.lines - (($got // "") | split("\n"))) == []
    elif $step.type == "jsonSetProgramCommand" then
      (if $step.within then $got else {line: $got} end) as $entry
      | ($step.within.key // "line") as $key
      | ($step.within.value // {} | to_entries | all(. as $e | $entry[$e.key] == $e.value))
        and (($entry[$key] | type) == "string")
        and ($entry[$key] | endswith(" " + ($step.args | join(" "))))
    else false end'

die() {
  printf 'FAIL: %s\n' "$1" >&2
  if [ $# -gt 1 ] && [ -f "$2" ]; then
    printf '%s\n' '--- output of the program:' >&2
    cat "$2" >&2
  fi
  exit 1
}

# Every file and folder under $1 with its mode, and each file's SHA-256.
tree_of() {
  (cd "$1" && find . -mindepth 1 | LC_ALL=C sort | while IFS= read -r path; do
    if [ -L "$path" ]; then
      printf 'link %s -> %s\n' "$path" "$(readlink "$path")"
    elif [ -d "$path" ]; then
      printf 'dir  %s %s\n' "$path" "$(stat -c %a "$path")"
    else
      printf 'file %s %s %s\n' "$path" "$(stat -c %a "$path")" "$(sha256sum <"$path" | cut -d' ' -f1)"
    fi
  done)
}

same_tree() { # same_tree <tree before> <what>
  tree_of "$home" >"$dir/tree.after"
  printf '%s\n' "$1" >"$dir/tree.before"
  if ! diff -u "$dir/tree.before" "$dir/tree.after" >"$dir/tree.diff"; then
    cat "$dir/tree.diff" >&2
    die "$name: the home folder is not as before $2"
  fi
}

# A person's own files: Claude Code's two files, Codex's config, a shell
# profile, and the
# program, which `archestra connect` puts there before the setup (`dev
# apply-plan` installs nothing).
seed_home() {
  mkdir -p "$home/.claude" "$home/.archestra/bin"
  printf '{\n  "numStartups": 12,\n  "theme": "dark"\n}\n' >"$home/.claude.json"
  printf '{\n  "permissions": {\n    "allow": [\n      "Bash(ls:*)"\n    ]\n  },\n  "env": {\n    "EDITOR": "vi"\n  }\n}\n' \
    >"$home/.claude/settings.json"
  mkdir -p "$home/.codex"
  printf '# My Codex settings.\nmodel = "gpt-5" # the default\nmodel_provider = "openai"\n\n[mcp_servers.notes]\ncommand = "notes-server"\n' \
    >"$home/.codex/config.toml"
  printf '# my own lines\nexport EDITOR=vi\n' >"$home/.bashrc"
  printf 'program\n' >"$home/.archestra/bin/archestra"
  chmod 755 "$home/.archestra/bin/archestra"
}

file_of() { # file_of <base> <rel>
  case $1 in
    home | claudeConfigHome) printf '%s/%s' "$home" "$2" ;;
    archestraDir) printf '%s/.archestra/%s' "$home" "$2" ;;
    claudeConfigDir) printf '%s/.claude/%s' "$home" "$2" ;;
    codexHome) printf '%s/.codex/%s' "$home" "$2" ;;
    *) die "$name: unknown base $1" ;;
  esac
}

run() { # run <output file> <arguments...>: sets $code
  out=$1
  shift
  set +e
  HOME=$home PATH=$dir/bin:$PATH TMPDIR=$dir LANG=C.UTF-8 NO_COLOR=1 \
    "$program" "$@" >"$out" 2>&1 </dev/null
  code=$?
  set -e
}

# The lines that hold the TOML value of a step (input) in its file: a table
# has its header and those of the tables in it, any other value its
# `key = value` line. A table that holds only tables has no header of its
# own. The fixtures' keys and values need no other quoting than JSON's, which
# TOML shares for them.
TOML_LINES='def bare: if test("^[A-Za-z0-9_-]+$") then . else tojson end;
  def tables($at):
    (if length == 0 or any(.[]; type != "object") then "[" + ($at | join(".")) + "]" else empty end),
    (to_entries[] | select(.value | type == "object") | .key as $key | .value | tables($at + [$key | bare]));
  . as $step | ($step.at | map(bare)) as $keys
  | if ($step.value | type) == "object" then $step.value | tables($keys)
    else ($keys[-1]) + " = " + ($step.value | tojson) end'

# Each step's change is in place after the connect.
check_steps() {
  count=$(jq '.steps | length' "$plan")
  i=0
  while [ "$i" -lt "$count" ]; do
    jq -c ".steps[$i]" "$plan" >"$dir/step.json"
    step=$dir/step.json
    id=$(jq -r .id "$step")
    type=$(jq -r .type "$step")
    case $type in
      jsonSet | jsonSetProgramCommand | jsonListAdd | jsonStringLines)
        file=$(file_of "$(jq -r .file.base "$step")" "$(jq -r .file.rel "$step")")
        jq -e --slurpfile doc "$file" "$LANDED" "$step" >/dev/null ||
          die "$name: step $id is not in $file" "$dir/apply.out"
        ;;
      fileWrite)
        file=$(file_of "$(jq -r .path.base "$step")" "$(jq -r .path.rel "$step")")
        jq -j .content "$step" >"$dir/expected"
        cmp -s "$dir/expected" "$file" || die "$name: step $id: $file has other content" "$dir/apply.out"
        ;;
      profileBlock)
        block=$(jq -r .block "$step")
        for shell in bash zsh; do
          [ "$(jq -r ".shells.$shell // empty" "$step")" ] || continue
          profile=$home/.${shell}rc
          if ! grep -qxF -- "# >>> archestra $block >>>" "$profile" ||
            ! grep -qxF -- "# <<< archestra $block <<<" "$profile"; then
            die "$name: step $id: no $block block in $profile" "$dir/apply.out"
          fi
        done
        ;;
      tomlSet)
        file=$(file_of "$(jq -r .file.base "$step")" "$(jq -r .file.rel "$step")")
        jq -r "$TOML_LINES" "$step" >"$dir/lines"
        while IFS= read -r line; do
          grep -qxF -- "$line" "$file" || die "$name: step $id: $line is not in $file" "$dir/apply.out"
        done <"$dir/lines"
        ;;
      codexModelCatalog)
        # The stand-in's own list, with every model set to call its tools
        # directly.
        file=$(file_of "$(jq -r .path.base "$step")" "$(jq -r .path.rel "$step")")
        jq -e '.models | length > 0 and all(.tool_mode == "direct")' "$file" >/dev/null ||
          die "$name: step $id: $file is no model list with direct tool calls" "$dir/apply.out"
        grep -qxF -- "debug models --bundled" "$dir/app.log" ||
          die "$name: step $id: codex was not asked for its model list" "$dir/apply.out"
        ;;
      codexMarketplace)
        grep -qxF -- "[marketplaces.$(jq -r .name "$step")]" "$home/.codex/config.toml" ||
          die "$name: step $id: the marketplace is not in config.toml" "$dir/apply.out"
        grep -qxF -- "plugin marketplace add $(jq -r .cloneUrl "$step")" "$dir/app.log" ||
          die "$name: step $id: codex did not add the marketplace" "$dir/apply.out"
        ;;
      claudeCodeMarketplace)
        jq -e --slurpfile step "$step" \
          '.extraKnownMarketplaces[$step[0].name].source.url == $step[0].cloneUrl' \
          "$home/.claude/settings.json" >/dev/null ||
          die "$name: step $id: the marketplace is not declared" "$dir/apply.out"
        grep -qxF -- "plugin marketplace add --scope user $(jq -r .cloneUrl "$step")" "$dir/app.log" ||
          die "$name: step $id: claude did not add the marketplace" "$dir/apply.out"
        ;;
      command)
        grep -qxF -- "$(jq -r '.argv[1:] | join(" ")' "$step")" "$dir/app.log" ||
          die "$name: step $id: the app did not run $(jq -c .argv "$step")" "$dir/apply.out"
        if [ "$(jq -r '.present // empty' "$step")" ]; then
          file=$(file_of "$(jq -r .present.file.base "$step")" "$(jq -r .present.file.rel "$step")")
          case $file in
            *.toml)
              # A table: its header.
              grep -qxF -- "$(jq -r '{at: .present.at, value: {}} | '"$TOML_LINES" "$step")" "$file"
              ;;
            *)
              jq -e --slurpfile doc "$file" '. as $step | $doc[0] | getpath($step.present.at) != null' "$step" \
                >/dev/null
              ;;
          esac || die "$name: step $id: its result is not in $file" "$dir/apply.out"
        fi
        ;;
      jsonRemove | tomlRemove | note) ;; # Nothing to see on a home folder that never had the key.
      *) die "$name: step $id has the type $type, which this check does not know yet: teach it" "$dir/apply.out" ;;
    esac
    i=$((i + 1))
  done
}

for tool in node nodejs python3 python; do
  if found=$(command -v "$tool"); then
    die "$tool is on the PATH ($found): this image is not clean"
  fi
done
case $git in
  present) found=$(command -v git) || die "git is not on the PATH" ;;
  absent)
    if found=$(command -v git); then die "git is on the PATH ($found)"; fi
    found="not on the PATH"
    ;;
  *) die "usage: in-image.sh <archestra program> <plans folder> <present|absent>" ;;
esac
echo "No node, nodejs, python3 or python on the PATH. git: $found."
echo "Program: $("$program" --version)"

for plan in "$plans"/*.json; do
  name=$(basename "$plan" .json)
  case $name in *-windows)
    echo "skip $name: a plan for Windows"
    continue
    ;;
  esac
  dir=$work/$name
  home=$dir/home
  mkdir -p "$home" "$dir/bin"
  seed_home
  for app_command in claude codex; do
    printf '#!/bin/sh\nexec /bin/sh %s %s "$@"\n' "$here/$app_command-stand-in.sh" "$dir/app.log" >"$dir/bin/$app_command"
    chmod 755 "$dir/bin/$app_command"
  done
  : >"$dir/app.log"
  jq '[.steps[] | select(.type == "claudeCodeMarketplace" or .type == "codexMarketplace") | {key: .cloneUrl, value: .name}] | from_entries' \
    "$plan" >"$dir/app.log.marketplaces.json"
  app=$(jq -r .clientId "$plan")
  before=$(tree_of "$home")

  if [ "$(jq -r .needsGit "$plan")" = true ] && [ "$git" = absent ]; then
    run "$dir/apply.out" dev apply-plan "$plan"
    refusal=$code
    [ "$refusal" -ne 0 ] || die "$name: dev apply-plan connected without git" "$dir/apply.out"
    grep -qF -- "$GIT_MESSAGE" "$dir/apply.out" || die "$name: no git message (exit $refusal)" "$dir/apply.out"
    [ ! -s "$dir/app.log" ] || die "$name: the app ran: $(cat "$dir/app.log")"
    same_tree "$before" "after the refusal"
    run "$dir/undo.out" dev undo "$app"
    if [ "$code" -ne 0 ] || ! grep -qF -- "There is nothing to remove." "$dir/undo.out"; then
      die "$name: dev undo after the refusal (exit $code)" "$dir/undo.out"
    fi
    same_tree "$before" "after dev undo"
    echo "ok   $name: refused without git (exit $refusal), nothing changed"
    refused=$((refused + 1))
    continue
  fi

  run "$dir/apply.out" dev apply-plan "$plan"
  [ "$code" -eq 0 ] || die "$name: dev apply-plan ended with $code" "$dir/apply.out"
  grep -qE '^  .+   connected$' "$dir/apply.out" || die "$name: not connected" "$dir/apply.out"
  [ -f "$home/.archestra/connections/$app.json" ] || die "$name: no receipt" "$dir/apply.out"
  check_steps
  [ "$(tree_of "$home")" != "$before" ] || die "$name: the setup changed nothing" "$dir/apply.out"
  calls=$(wc -l <"$dir/app.log")
  run "$dir/undo.out" dev undo "$app"
  [ "$code" -eq 0 ] || die "$name: dev undo ended with $code" "$dir/undo.out"
  grep -qE '^  .+   disconnected$' "$dir/undo.out" || die "$name: not disconnected" "$dir/undo.out"
  same_tree "$before" "after dev undo"
  echo "ok   $name: connected ($calls app calls) and disconnected, home folder as before"
  connected=$((connected + 1))
done

[ "$connected" -gt 0 ] || die "no plan was connected"
[ "$git" = present ] || [ "$refused" -gt 0 ] || die "no plan that needs git was refused"
echo "Clean image, git $git: $connected connected and disconnected, $refused refused."
