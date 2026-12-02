#!/usr/bin/env bash
# Finish a private ZIP after the workflow staples and validates the app.
set -euo pipefail

APP="${1:?expected app path}"
PENDING_ZIP="${2:?expected absolute path to the private ZIP}"
FINAL_ZIP="${3:?expected final ZIP path}"
TICKET="$APP/Contents/CodeResources"
TICKET_MEMBER="$(basename "$APP")/Contents/CodeResources"
STARTED=$SECONDS

# Info-ZIP can append the regular ticket without rewriting the compressed
# payload. Preserve ditto's handling of Apple metadata for other ticket shapes.
if [[ -s "$PENDING_ZIP" && -f "$TICKET" && ! -L "$TICKET" ]] &&
   ticket_attributes="$(/usr/bin/xattr "$TICKET")" && [[ -z "$ticket_attributes" ]] &&
   (cd "$(dirname "$APP")" && /usr/bin/zip -q -g -X "$PENDING_ZIP" "$TICKET_MEMBER") &&
   /usr/bin/unzip -p "$PENDING_ZIP" "$TICKET_MEMBER" | cmp -s - "$TICKET"; then
  mode=append-ticket
else
  mode=full-archive
  rm -f "$PENDING_ZIP"
  /usr/bin/ditto -c -k --sequesterRsrc --keepParent "$APP" "$PENDING_ZIP"
fi

test -s "$PENDING_ZIP"
mv -f "$PENDING_ZIP" "$FINAL_ZIP"
echo "[release-timing] distribution_zip_seconds=$((SECONDS - STARTED)) bytes=$(stat -f %z "$FINAL_ZIP") mode=$mode"
