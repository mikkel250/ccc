#!/usr/bin/env bash
# Installs the pinned scanners for CI (.github/workflows/security.yml), so
# scripts/security/scan.sh finds them on PATH. Locally, use Homebrew instead:
#   brew install gitleaks trivy semgrep zizmor shellcheck
#
#   scripts/security/install-tools.sh <shellcheck|gitleaks|trivy|semgrep|zizmor|all> <dir>
#
# Binaries go to <dir>/bin, which is appended to $GITHUB_PATH when that is set.
# gitleaks, trivy and shellcheck are linux-x64 release binaries pinned by
# version and sha256 in tools.lock. Semgrep and zizmor come from PyPI through
# the hash-locked files in requirements/. Any checksum or hash mismatch fails
# the install before anything is unpacked or run.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
usage="usage: $0 <shellcheck|gitleaks|trivy|semgrep|zizmor|all> <dir>"
target=${1:?$usage}
dest=${2:?$usage}
mkdir -p "$dest/bin"
dest=$(cd "$dest" && pwd)

sha256_of() {
  if command -v sha256sum >/dev/null; then sha256sum -- "$1"; else shasum -a 256 -- "$1"; fi | cut -d' ' -f1
}

# install_binary <tool>: download the asset tools.lock names, check its
# sha256, then unpack it and copy out the one executable.
install_binary() {
  local tool=$1 version sha url dl got found
  [[ $(uname -s)-$(uname -m) == Linux-x86_64 ]] || {
    echo "$tool: tools.lock pins linux-x64 binaries; on this platform run: brew install $tool" >&2
    return 1
  }
  read -r version sha url < <(awk -v tool="$tool" '$1 == tool { print $2, $3, $4; exit }' "$here/tools.lock") || true
  [[ ${version:-} && ${sha:-} =~ ^[0-9a-f]{64}$ && ${url:-} == https://github.com/* ]] || {
    echo "$tool: no usable entry in tools.lock" >&2
    return 1
  }
  dl=$(mktemp -d "${TMPDIR:-/tmp}/install-$tool.XXXXXXXX")
  curl -fsSL --proto '=https' --tlsv1.2 --retry 3 --retry-delay 2 -o "$dl/asset" "$url"
  got=$(sha256_of "$dl/asset")
  [[ $got == "$sha" ]] || {
    echo "$tool $version: sha256 mismatch for $url" >&2
    echo "  expected $sha" >&2
    echo "  got      $got" >&2
    rm -rf -- "$dl"
    return 1
  }
  mkdir "$dl/unpacked"
  tar -xf "$dl/asset" -C "$dl/unpacked"
  found=$(find "$dl/unpacked" -type f -name "$tool")
  [[ -n $found && $found != *$'\n'* ]] || {
    echo "$tool $version: expected one file named $tool in the archive" >&2
    rm -rf -- "$dl"
    return 1
  }
  install -m 0755 "$found" "$dest/bin/$tool"
  rm -rf -- "$dl"
  echo "installed $tool $version (sha256 $sha)"
}

# install_pip <tool> <command>...: a private virtualenv per tool. pip refuses
# any package whose hash is not in the requirements file, and wheels only, so
# no package build script runs.
install_pip() {
  local tool=$1 venv=$dest/venv-$1 cmd
  shift
  python3 -m venv "$venv"
  "$venv/bin/python" -m pip install --quiet --disable-pip-version-check --no-input \
    --require-hashes --only-binary :all: -r "$here/requirements/$tool.txt"
  for cmd in "$@"; do ln -sf "$venv/bin/$cmd" "$dest/bin/$cmd"; done
  echo "installed $tool from requirements/$tool.txt"
}

install_tool() {
  case $1 in
    shellcheck | gitleaks | trivy) install_binary "$1" ;;
    # The semgrep command runs pysemgrep from PATH.
    semgrep) install_pip semgrep semgrep pysemgrep ;;
    zizmor) install_pip zizmor zizmor ;;
    *) echo "$usage" >&2; return 2 ;;
  esac
}

if [[ $target == all ]]; then
  for tool in shellcheck gitleaks trivy semgrep zizmor; do install_tool "$tool"; done
else
  install_tool "$target"
fi
if [[ -n ${GITHUB_PATH:-} ]]; then echo "$dest/bin" >> "$GITHUB_PATH"; fi
