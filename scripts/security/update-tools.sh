#!/usr/bin/env bash
# Refreshes the scanner pins that CI installs. Needs gh, curl and node, plus
# uv for semgrep and zizmor.
#
#   scripts/security/update-tools.sh <shellcheck|gitleaks|trivy|semgrep|zizmor|all> [version]
#
# Without a version it takes the newest release that is at least COOLDOWN_DAYS
# old. For gitleaks, trivy and shellcheck it downloads the linux-x64 asset,
# requires its sha256 to match what the project published, and rewrites the
# line in tools.lock. For semgrep and zizmor it rewrites requirements/<tool>.in
# and recompiles requirements/<tool>.txt with hashes; Dependabot normally does
# that, so this is for a manual bump or a broken Dependabot PR. Review the diff,
# then run `npm run security` and `npm run security:selftest`.
set -euo pipefail

COOLDOWN_DAYS=7
# What Dependabot runs for pip-compile files.
PIP_TOOLS_VERSION=7.5.3
PIP_VERSION=26.1.1

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
usage="usage: $0 <shellcheck|gitleaks|trivy|semgrep|zizmor|all> [version]"
target=${1:?$usage}
wanted=${2:-}
cutoff=$(node -e 'console.log(new Date(Date.now() - Number(process.argv[1]) * 86400000).toISOString())' "$COOLDOWN_DAYS")

sha256_of() {
  if command -v sha256sum >/dev/null; then sha256sum -- "$1"; else shasum -a 256 -- "$1"; fi | cut -d' ' -f1
}

# newest_release <owner/repo>: newest non-draft, non-prerelease tag older than the cooldown.
newest_release() {
  gh api "repos/$1/releases?per_page=30" \
    --jq "[.[] | select((.draft or .prerelease) | not) | select(.published_at <= \"$cutoff\")][0].tag_name"
}

update_binary() {
  local tool=$1 repo version tag asset sums base dl got published digest source line
  case $tool in
    gitleaks) repo=gitleaks/gitleaks ;;
    trivy) repo=aquasecurity/trivy ;;
    shellcheck) repo=koalaman/shellcheck ;;
  esac
  tag=${wanted:+v${wanted#v}}
  [[ -n $tag ]] || tag=$(newest_release "$repo")
  [[ $tag =~ ^v[0-9]+(\.[0-9]+)+$ ]] || { echo "$tool: no usable release tag (${tag:-none})" >&2; return 1; }
  version=${tag#v}
  case $tool in
    gitleaks) asset=gitleaks_${version}_linux_x64.tar.gz sums=gitleaks_${version}_checksums.txt ;;
    trivy) asset=trivy_${version}_Linux-64bit.tar.gz sums=trivy_${version}_checksums.txt ;;
    shellcheck) asset=shellcheck-$tag.linux.x86_64.tar.xz sums= ;;
  esac
  base=https://github.com/$repo/releases/download/$tag
  dl=$(mktemp -d "${TMPDIR:-/tmp}/update-$tool.XXXXXXXX")
  curl -fsSL --proto '=https' --tlsv1.2 -o "$dl/asset" "$base/$asset"
  got=$(sha256_of "$dl/asset")
  # The digest GitHub recorded when the asset was uploaded.
  digest=$(gh api "repos/$repo/releases/tags/$tag" --jq ".assets[] | select(.name == \"$asset\") | .digest // \"\"")
  digest=${digest#sha256:}
  if [[ -n $sums ]]; then
    curl -fsSL --proto '=https' --tlsv1.2 -o "$dl/sums" "$base/$sums"
    published=$(awk -v name="$asset" '$2 == name { print $1 }' "$dl/sums")
    source=$base/$sums
  else
    published=$digest
    source=https://api.github.com/repos/$repo/releases/tags/$tag
  fi
  rm -rf -- "$dl"
  [[ $published =~ ^[0-9a-f]{64}$ && $got == "$published" && (-z $digest || $got == "$digest") ]] || {
    echo "$tool $version: sha256 of the download does not match the published checksum" >&2
    echo "  download  $got" >&2
    echo "  published ${published:-none} ($source)" >&2
    echo "  github    ${digest:-none}" >&2
    return 1
  }
  line="$tool $version $got $base/$asset $source"
  awk -v tool="$tool" -v line="$line" '$1 == tool { print line; next } { print }' "$here/tools.lock" > "$here/tools.lock.new"
  mv "$here/tools.lock.new" "$here/tools.lock"
  echo "$tool: pinned $version ($got)"
}

update_pip() {
  local tool=$1 dir=$here/requirements repo version python new
  case $tool in
    semgrep) repo=semgrep/semgrep ;;
    zizmor) repo=zizmorcore/zizmor ;;
  esac
  version=$wanted
  [[ -n $version ]] || version=$(newest_release "$repo")
  version=${version#v}
  [[ $version =~ ^[0-9]+(\.[0-9]+)+$ ]] || { echo "$tool: no usable release (${version:-none})" >&2; return 1; }
  python=$(cat "$dir/.python-version")
  # Compiled aside under the same file names, and moved into place only on
  # success, so a failure leaves both pin files as they were.
  new=$(mktemp -d "${TMPDIR:-/tmp}/update-$tool.XXXXXXXX")
  printf '%s==%s\n' "$tool" "$version" > "$new/$tool.in"
  # Resolved with Python 3.12 (requirements/.python-version), which CI uses.
  # PIP_UPLOADED_PRIOR_TO applies the cooldown to every dependency.
  (cd "$new" && PIP_UPLOADED_PRIOR_TO=$cutoff \
    CUSTOM_COMPILE_COMMAND="pip-compile --allow-unsafe --generate-hashes --output-file=$tool.txt --strip-extras $tool.in" \
    uvx --python "$python" --from "pip-tools==$PIP_TOOLS_VERSION" --with "pip==$PIP_VERSION" \
    pip-compile --quiet --upgrade --allow-unsafe --generate-hashes --strip-extras --output-file="$tool.txt" "$tool.in") || {
    rm -rf -- "$new"
    echo "$tool: pip-compile failed; requirements/ is unchanged" >&2
    return 1
  }
  mv "$new/$tool.in" "$new/$tool.txt" "$dir/"
  rm -rf -- "$new"
  echo "$tool: recompiled requirements/$tool.txt from $(cat "$dir/$tool.in")"
}

update_tool() {
  case $1 in
    shellcheck | gitleaks | trivy) update_binary "$1" ;;
    semgrep | zizmor) update_pip "$1" ;;
    *) echo "$usage" >&2; return 2 ;;
  esac
}

if [[ $target == all ]]; then
  [[ -z $wanted ]] || { echo "a version needs one tool" >&2; exit 2; }
  for tool in shellcheck gitleaks trivy semgrep zizmor; do update_tool "$tool"; done
else
  update_tool "$target"
fi
