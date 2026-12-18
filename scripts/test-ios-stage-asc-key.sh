#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT
mkdir -p "$tmp_dir/staging"
export ASC_STAGING_ROOT="$tmp_dir/staging"
export GITHUB_ENV="$tmp_dir/github-env"
: > "$GITHUB_ENV"

cat > "$tmp_dir/fixture" <<'KEY'
SYNTHETIC-HEADER
SYNTHETIC-MULTILINE-FIXTURE-DO-NOT-USE
SYNTHETIC-FOOTER
KEY

bash "$repo_root/scripts/ios-stage-asc-key.sh" < "$tmp_dir/fixture" > "$tmp_dir/stdout" 2> "$tmp_dir/stderr"
key_path="$(sed -n 's/^ASC_KEY_PATH=//p' "$GITHUB_ENV")"
[[ -f "$key_path" ]]
file_mode() {
  if [[ "$(uname -s)" == Darwin ]]; then
    stat -f '%Lp' "$1"
  else
    stat -c '%a' "$1"
  fi
}
[[ "$(file_mode "$key_path")" == 600 ]]
[[ "$(file_mode "$(dirname "$key_path")")" == 700 ]]
cmp "$tmp_dir/fixture" "$key_path"
[[ "$(cat "$GITHUB_ENV")" == "ASC_KEY_PATH=$key_path" ]]
[[ ! -s "$tmp_dir/stdout" && ! -s "$tmp_dir/stderr" ]]
if grep -Fq 'SYNTHETIC-MULTILINE-FIXTURE' "$GITHUB_ENV" "$tmp_dir/stdout" "$tmp_dir/stderr"; then
  echo 'key material reached environment or log output' >&2
  exit 1
fi

# Guard the workflow handoff itself, not only the staging script.
workflow="$repo_root/.github/workflows/ios-ship.yml"
if grep -Eq 'for name in .*ASC_KEY_P8' "$workflow"; then
  echo 'workflow still propagates the multiline key through an environment mask' >&2
  exit 1
fi
if ! grep -Fq 'scripts/ios-stage-asc-key.sh' "$workflow"; then
  echo 'workflow does not use the protected key-file handoff' >&2
  exit 1
fi

# A second handoff cannot overwrite the first key, including through aliases.
bash "$repo_root/scripts/ios-stage-asc-key.sh" < "$tmp_dir/fixture" > "$tmp_dir/stdout" 2> "$tmp_dir/stderr"
second_path="$(tail -n 1 "$GITHUB_ENV" | sed 's/^ASC_KEY_PATH=//')"
[[ "$key_path" != "$second_path" ]]
cmp "$tmp_dir/fixture" "$key_path"
cmp "$tmp_dir/fixture" "$second_path"

# Empty input must not publish a path or leave a partial key directory.
cp "$GITHUB_ENV" "$tmp_dir/before-empty-env"
if bash "$repo_root/scripts/ios-stage-asc-key.sh" < /dev/null > "$tmp_dir/stdout" 2> "$tmp_dir/stderr"; then
  echo 'empty key input was accepted' >&2
  exit 1
fi
cmp "$GITHUB_ENV" "$tmp_dir/before-empty-env"
[[ "$(find "$ASC_STAGING_ROOT" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')" == 2 ]]

# Exercise the actual workflow run block using a fake Infisical CLI.
# No Apple or Infisical credentials are used by this test.
python3 - "$workflow" "$tmp_dir/workflow-load.sh" <<'PYTHON'
import pathlib, sys
text = pathlib.Path(sys.argv[1]).read_text()
section = text.split('      - name: Load Infisical signing secrets\n', 1)[1]
section = section.split('\n      - name:', 1)[0]
run = section.split('        run: |\n', 1)[1]
pathlib.Path(sys.argv[2]).write_text('\n'.join(line[10:] for line in run.splitlines() if line.startswith('          ')) + '\n')
PYTHON
mkdir "$tmp_dir/bin" "$tmp_dir/workspace" "$tmp_dir/workspace/scripts"
ln -s "$repo_root/scripts/ios-stage-asc-key.sh" "$tmp_dir/workspace/scripts/ios-stage-asc-key.sh"
cat > "$tmp_dir/workspace/scripts/ios-appstore-gm-prepare.sh" <<'IMPORT'
#!/usr/bin/env bash
set -euo pipefail
[[ -n "${IOS_DIST_P12_BASE64:-}" && -n "${IOS_DIST_P12_PASSWORD:-}" && -s "${ASC_KEY_PATH:-}" ]]
if [[ "${ASC_TEST_MULTILINE_P12:-}" == 1 ]]; then
  [[ "$IOS_DIST_P12_BASE64" == SYNTHETIC-P12-FIRSTSYNTHETIC-P12-CONTINUATION ]]
fi
touch "$ASC_TEST_IMPORT_MARKER"
IMPORT
cat > "$tmp_dir/bin/infisical" <<'CLI'
#!/usr/bin/env bash
case "${1:-}" in
  login) printf '%s\n' synthetic-session-token ;;
  secrets)
    proj=""
    for arg in "$@"; do
      case "$arg" in --projectId=*) proj="${arg#--projectId=}" ;; esac
    done
    # Simulate a machine identity that cannot read Fleet-OPS /asc.
    if [[ "${ASC_TEST_FLEET_EMPTY:-}" == 1 && "$proj" == 8dae6d03-8f12-48b2-adf3-e5c1b881c8c5 ]]; then
      exit 0
    fi
    if [[ "${3:-}" == ASC_KEY_P8 ]]; then
      cat "$ASC_TEST_FIXTURE"
    elif [[ "${3:-}" == IOS_DIST_P12_BASE64 && "${ASC_TEST_MULTILINE_P12:-}" == 1 ]]; then
      printf '%s\n' SYNTHETIC-P12-FIRST SYNTHETIC-P12-CONTINUATION
    else
      printf 'synthetic-%s\n' "${3:-value}"
    fi
    ;;
  *) exit 1 ;;
esac
CLI
chmod 700 "$tmp_dir/bin/infisical"
: > "$tmp_dir/workflow-env"
env -u ASC_KEY_P8 PATH="$tmp_dir/bin:$PATH" \
  GITHUB_WORKSPACE="$tmp_dir/workspace" GITHUB_ENV="$tmp_dir/workflow-env" \
  INFISICAL_PROJECT_ID=synthetic-project \
  INFISICAL_UNIVERSAL_AUTH_CLIENT_ID=synthetic-client \
  INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET=synthetic-secret \
  ASC_TEST_FIXTURE="$tmp_dir/fixture" ASC_TEST_IMPORT_MARKER="$tmp_dir/imported" \
  bash "$tmp_dir/workflow-load.sh" > "$tmp_dir/workflow-stdout" 2> "$tmp_dir/workflow-stderr"
if grep -Fq -f "$tmp_dir/fixture" "$tmp_dir/workflow-env" "$tmp_dir/workflow-stdout" "$tmp_dir/workflow-stderr"; then
  echo 'workflow leaked multiline key material' >&2
  exit 1
fi
[[ "$(grep -c '^ASC_KEY_PATH=' "$tmp_dir/workflow-env")" == 1 ]]
workflow_key="$(sed -n 's/^ASC_KEY_PATH=//p' "$tmp_dir/workflow-env")"
cmp "$tmp_dir/fixture" "$workflow_key"
[[ "$(file_mode "$workflow_key")" == 600 ]]
[[ ! -s "$tmp_dir/workflow-stderr" ]]
[[ -f "$tmp_dir/imported" ]]
if grep -q '^IOS_DIST_P12_' "$tmp_dir/workflow-env"; then
  echo 'certificate credentials escaped the import step' >&2
  exit 1
fi

# Wrapped P12 must be normalized before masking/import, without crossing GITHUB_ENV.
: > "$tmp_dir/multiline-env"
env -u ASC_KEY_P8 PATH="$tmp_dir/bin:$PATH" \
  GITHUB_WORKSPACE="$tmp_dir/workspace" GITHUB_ENV="$tmp_dir/multiline-env" \
  INFISICAL_PROJECT_ID=synthetic-project \
  INFISICAL_UNIVERSAL_AUTH_CLIENT_ID=synthetic-client \
  INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET=synthetic-secret \
  ASC_TEST_FIXTURE="$tmp_dir/fixture" ASC_TEST_IMPORT_MARKER="$tmp_dir/wrapped-import" \
  ASC_TEST_MULTILINE_P12=1 bash "$tmp_dir/workflow-load.sh" \
  > "$tmp_dir/multiline-stdout" 2> "$tmp_dir/multiline-stderr"
[[ -e "$tmp_dir/wrapped-import" ]]
if grep -Fq 'SYNTHETIC-P12-' "$tmp_dir/multiline-env" "$tmp_dir/multiline-stderr" ||
   grep -v '^::add-mask::' "$tmp_dir/multiline-stdout" | grep -Fq 'SYNTHETIC-P12-'; then
  echo 'wrapped certificate material leaked outside import' >&2
  exit 1
fi
[[ ! -s "$tmp_dir/multiline-stderr" ]]

# Fleet-OPS /asc is the source when it is readable in full.
grep -Fq 'ASC credential source: Fleet-OPS /asc' "$tmp_dir/workflow-stdout"
if grep -Fq '::warning::' "$tmp_dir/workflow-stdout"; then
  echo 'Fleet-OPS /asc path emitted a fallback warning' >&2
  exit 1
fi

# Fleet-OPS /asc is the only source.  An unreadable /asc fails the load step
# with a named error and imports nothing:  there is no project-root fallback
# (removed 2026-12-18), so a missing grant can never silently substitute the
# stale copies in this project's root.
: > "$tmp_dir/fallback-env"
if env -u ASC_KEY_P8 PATH="$tmp_dir/bin:$PATH" \
  GITHUB_WORKSPACE="$tmp_dir/workspace" GITHUB_ENV="$tmp_dir/fallback-env" \
  INFISICAL_PROJECT_ID=synthetic-project \
  INFISICAL_UNIVERSAL_AUTH_CLIENT_ID=synthetic-client \
  INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET=synthetic-secret \
  ASC_TEST_FIXTURE="$tmp_dir/fixture" ASC_TEST_IMPORT_MARKER="$tmp_dir/fallback-import" \
  ASC_TEST_FLEET_EMPTY=1 bash "$tmp_dir/workflow-load.sh" \
  > "$tmp_dir/fallback-stdout" 2> "$tmp_dir/fallback-stderr"; then
  echo 'unreadable Fleet-OPS /asc was accepted' >&2
  exit 1
fi
[[ ! -e "$tmp_dir/fallback-import" ]]
grep -Fq '::error::Fleet-OPS /asc is not readable in full; the ASC credential has no other source' "$tmp_dir/fallback-stderr"
if grep -Fq 'ASC credential source:' "$tmp_dir/fallback-stdout"; then
  echo 'unreadable Fleet-OPS /asc still named a credential source' >&2
  exit 1
fi
[[ -z "$(sed -n 's/^ASC_KEY_PATH=//p' "$tmp_dir/fallback-env")" ]]

echo 'synthetic ASC key-file and workflow handoff passed'
