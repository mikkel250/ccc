#!/usr/bin/env bash
# Security scans for this repo, run the same way locally and in CI
# (.github/workflows/security.yml). Every scanner runs from PATH: Homebrew
# locally, scripts/security/install-tools.sh in CI.
#
#   scripts/security/scan.sh [shellcheck|gitleaks|trivy|semgrep|zizmor|all]
#
# Exits nonzero if any selected scanner finds something, is not installed, or
# scanned less than its floor in scan-report.mjs. With GH_TOKEN set, zizmor
# also runs its online audits. scripts/security/selftest.sh proves each scanner
# fails on a planted problem. See docs/test/security-scans.md.
set -euo pipefail

SCANNERS=(shellcheck gitleaks trivy semgrep zizmor)

root=$(git rev-parse --show-toplevel)
cd "$root"
here=$root/scripts/security

limit=()
command -v timeout >/dev/null && limit=(timeout -k 10 900)
run() { ${limit[@]+"${limit[@]}"} "$@"; }

report() { node "$here/scan-report.mjs" "$@"; }

tool_version() {
  case $1 in
    shellcheck) shellcheck --version | sed -n 's/^version: //p' ;;
    gitleaks) gitleaks version ;;
    trivy) trivy --version | sed -n 's/^Version: //p' ;;
    semgrep) semgrep --version ;;
    zizmor) zizmor --version | sed 's/^zizmor //' ;;
  esac 2>/dev/null | head -n1 | sed 's/^v//'
}

# The version CI installs: tools.lock for release binaries, the hash-locked
# requirements files for the tools installed with pip.
pinned_version() {
  case $1 in
    semgrep | zizmor) sed -n "s/^$1==\([0-9][0-9A-Za-z.]*\).*/\1/p" "$here/requirements/$1.txt" | head -n1 ;;
    *) awk -v tool="$1" '$1 == tool { print $2; exit }' "$here/tools.lock" ;;
  esac
}

# need <tool>: a missing tool fails its scan. A version other than the pinned
# one is a warning locally and a failure in CI.
need() {
  local tool=$1 have want
  command -v "$tool" >/dev/null || {
    echo "$tool: not installed. Install it with: brew install $tool" >&2
    return 1
  }
  have=$(tool_version "$tool") || true
  want=$(pinned_version "$tool") || true
  [[ -n $want ]] || { echo "$tool: no pinned version found under scripts/security" >&2; return 1; }
  echo "$tool: version ${have:-unknown} (pinned $want)"
  [[ $have == "$want" ]] && return 0
  if [[ ${CI:-} == true ]]; then
    echo "$tool: version ${have:-unknown} is not the pinned $want" >&2
    return 1
  fi
  echo "$tool: warning: version ${have:-unknown} is not the pinned $want, which CI runs" >&2
}

# tool_failed <tool> <status> <stderr-file>: the tool itself failed, as
# opposed to reporting findings.
tool_failed() {
  echo "$1: exited with status $2" >&2
  [[ ! -s $3 ]] || tail -n 20 -- "$3" | sed 's/^/  | /' >&2
  return 1
}

# The file-tree scanners read a copy of the tracked files plus untracked files
# that are not ignored, never the working tree. .env, secrets/, tmp/ and
# node_modules/ are ignored, so they are not copied; scan-report.mjs refuses
# the list if a private path is in it anyway. A symlink anywhere in a path
# refuses the export: it could bring in a file from outside the tree or from an
# ignored directory under an innocent name.
work=
tree=
# symlinked <path>: some component of the repo-relative path is a symlink.
symlinked() {
  local p=${1%/}
  while :; do
    [[ ! -L $p ]] || return 0
    [[ $p == */* ]] || return 1
    p=${p%/*}
  done
}
make_tree() {
  [[ -z $tree ]] || return 0
  local f linked=0
  while IFS= read -r -d '' f; do
    if symlinked "$f"; then
      printf 'export: refusing to scan symlinked path: %q\n' "$f" >&2
      linked=1
    elif [[ -f $f ]]; then
      printf '%s\0' "$f"
    fi
  done < <(git ls-files -z --cached --others --exclude-standard) > "$work/paths"
  ((linked == 0)) || return 1
  report export "$work/paths" || return 1
  mkdir "$work/tree" || return 1
  COPYFILE_DISABLE=1 tar -cf - --null -T "$work/paths" | tar -xf - -C "$work/tree" || return 1
  tree=$work/tree
}

# Shell scripts: *.sh plus extensionless files with a sh/bash shebang.
shebang_re='^#!.*[/ ](ba)?sh([[:space:]]|$)'
is_shell_script() {
  local first=
  [[ $1 != *.sh ]] || return 0
  [[ ${1##*/} != *.* ]] || return 1
  IFS= LC_ALL=C read -r first < "$tree/$1" || true
  [[ $first =~ $shebang_re ]]
}

scan_shellcheck() {
  need shellcheck || return 1
  make_tree || return 1
  local files=() f rc=0
  while IFS= read -r -d '' f; do
    if is_shell_script "$f"; then files+=("$f"); fi
  done < "$work/paths"
  echo '{"comments":[]}' > "$work/shellcheck.json"
  if ((${#files[@]} > 0)); then
    (cd "$tree" && run shellcheck -S warning -x -f json1 "${files[@]}") \
      > "$work/shellcheck.json" 2> "$work/shellcheck.err" || rc=$?
  fi
  report shellcheck "$work/shellcheck.json" "${#files[@]}" || return 1
  ((rc == 0)) || tool_failed shellcheck "$rc" "$work/shellcheck.err"
}

scan_gitleaks() {
  # --diff-merges=first-parent also scans what each merge changed, so a secret
  # added while resolving a conflict is caught. --redact keeps matches out of
  # the report, and the report is only ever summarized.
  need gitleaks || return 1
  local rc=0
  [[ $(git rev-parse --is-shallow-repository) == false ]] || {
    echo "gitleaks: shallow clone; fetch full history first" >&2
    return 1
  }
  echo '[]' > "$work/gitleaks.json"
  run gitleaks git "$root" --log-opts="--all --diff-merges=first-parent" --redact --no-banner --no-color \
    --config "$root/.gitleaks.toml" --report-format json --report-path "$work/gitleaks.json" \
    > "$work/gitleaks.log" 2>&1 || rc=$?
  report gitleaks "$work/gitleaks.json" "$work/gitleaks.log" || return 1
  ((rc == 0)) || tool_failed gitleaks "$rc" "$work/gitleaks.log"
}

scan_trivy() {
  need trivy || return 1
  make_tree || return 1
  local rc=0
  (cd "$tree" && run trivy fs --quiet --skip-version-check --disable-telemetry \
    --scanners vuln,misconfig,secret --severity HIGH,CRITICAL --include-dev-deps \
    --ignorefile .trivyignore.yaml --exit-code 1 --format json --output "$work/trivy.json" .) \
    2> "$work/trivy.err" || rc=$?
  report trivy "$work/trivy.json" || { [[ -s $work/trivy.json ]] || tool_failed trivy "$rc" "$work/trivy.err"; return 1; }
  ((rc == 0)) || tool_failed trivy "$rc" "$work/trivy.err"
}

scan_semgrep() {
  # --config auto picks registry rules for the languages present and requires
  # metrics, which never include source code. .semgrepignore replaces
  # Semgrep's default ignores, which skip test directories. A rule that times
  # out on a file is an error and fails the scan, so each rule gets 30 seconds
  # a file instead of the default 5, which a busy machine does not always meet.
  # --max-target-bytes 0: the default silently skips files over 1,000,000 bytes.
  need semgrep || return 1
  make_tree || return 1
  local rc=0
  (cd "$tree" && SEMGREP_SEND_METRICS=on run semgrep scan --config auto --metrics on \
    --timeout 30 --max-target-bytes 0 --disable-version-check --json --quiet .) > "$work/semgrep.json" 2> "$work/semgrep.err" || rc=$?
  report semgrep "$work/semgrep.json" || { [[ -s $work/semgrep.json ]] || tool_failed semgrep "$rc" "$work/semgrep.err"; return 1; }
  ((rc == 0)) || tool_failed semgrep "$rc" "$work/semgrep.err"
}

scan_zizmor() {
  need zizmor || return 1
  make_tree || return 1
  # Without --strict-collection zizmor skips an input it cannot parse and passes.
  local args=(--format json --strict-collection) rc=0 n=0 f
  while IFS= read -r -d '' f; do
    if [[ $f =~ ^\.github/workflows/[^/]+\.ya?ml$ ]]; then n=$((n + 1)); fi
  done < "$work/paths"
  if [[ -z ${GH_TOKEN:-} ]]; then
    echo "zizmor: GH_TOKEN unset, online audits skipped"
    args+=(--offline)
  fi
  echo '[]' > "$work/zizmor.json"
  if ((n > 0)); then
    (cd "$tree" && run zizmor "${args[@]}" .github) > "$work/zizmor.json" 2> "$work/zizmor.err" || rc=$?
  fi
  report zizmor "$work/zizmor.json" "$n" || { [[ -s $work/zizmor.json ]] || tool_failed zizmor "$rc" "$work/zizmor.err"; return 1; }
  # zizmor exits 10 or more when it has findings, which the report failed on.
  ((rc == 0)) || tool_failed zizmor "$rc" "$work/zizmor.err"
}

target=${1:-all}
known=0
for s in "${SCANNERS[@]}" all; do
  if [[ $s == "$target" ]]; then known=1; fi
done
if (($# > 1 || known == 0)); then
  echo "usage: $0 [shellcheck|gitleaks|trivy|semgrep|zizmor|all]" >&2
  exit 2
fi
command -v node >/dev/null || { echo "node: not installed. Install it with: brew install node" >&2; exit 1; }

work=$(mktemp -d "${TMPDIR:-/tmp}/security-scan.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT

case $target in
  all)
    failed=()
    for s in "${SCANNERS[@]}"; do
      echo "== $s"
      "scan_$s" || failed+=("$s")
    done
    ((${#failed[@]} == 0)) || { echo "failed: ${failed[*]}" >&2; exit 1; }
    echo "all security scans passed" ;;
  *) "scan_$target" ;;
esac
