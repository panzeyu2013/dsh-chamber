#!/usr/bin/env bash
# Prefetch one published, same-channel archive during the release build.
set -euo pipefail
STARTED=$SECONDS
ARCHIVE="${RUNNER_TEMP:?}/chamber-sparkle-signing-baseline.zip"
RELEASES="https://api.github.com/repos/${GITHUB_REPOSITORY:?}/releases"
HTTP=(--fail --silent --show-error --location --proto '=https' --proto-redir '=https' --connect-timeout 5)
CURRENT_NAME="dsh-chamber-${VERSION:?}-macos-arm64.zip"

if [[ "$VERSION" == *-* ]]; then
  TAG="${SPARKLE_BETA_ROLLING_TAG:?}"
  RELEASE="$(curl "${HTTP[@]}" --max-time 15 "$RELEASES/tags/$TAG")"
  NAME="$(jq -r --arg current "$CURRENT_NAME" '
    .assets[].name | select(. != $current and test("^dsh-chamber-[0-9]+\\.[0-9]+\\.[0-9]+-beta\\.[0-9]+-macos-arm64\\.zip$"))
  ' <<<"$RELEASE" | sort -Vr | sed -n '1p')"
else
  RELEASE="$(curl "${HTTP[@]}" --max-time 15 "$RELEASES/latest")"
  TAG="$(jq -r .tag_name <<<"$RELEASE")"
  [[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && "$TAG" != "v$VERSION" ]] || exit 0
  jq -e 'any(.assets[]; .name == "appcast-swift.xml")' <<<"$RELEASE" >/dev/null || exit 0
  NAME="dsh-chamber-${TAG#v}-macos-arm64.zip"
fi
[[ -n "$NAME" ]] || exit 0
DIGEST="$(jq -r --arg name "$NAME" '.assets[] | select(.name == $name) | .digest // ""' <<<"$RELEASE")"
[[ "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || exit 0

curl "${HTTP[@]}" --max-time 75 \
  "https://github.com/$GITHUB_REPOSITORY/releases/download/$TAG/$NAME" -o "$ARCHIVE.partial"
printf '%s  %s\n' "${DIGEST#sha256:}" "$ARCHIVE.partial" | shasum -a 256 -c - >/dev/null
printf '%s\n' "$DIGEST" > "$ARCHIVE.sha256"
mv "$ARCHIVE.partial" "$ARCHIVE"
echo "[release-timing] signing_baseline_fetch_seconds=$((SECONDS - STARTED)) asset=$TAG/$NAME"
