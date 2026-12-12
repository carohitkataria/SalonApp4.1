#!/usr/bin/env bash
# Runs for ever as a systemd service (installed by startup.sh). Deploys when the
# instance metadata value `deploy-rev` changes, so a deploy is one command from
# anywhere, without logging in:
#   gcloud compute instances add-metadata salonhub-shifain --zone asia-south1-a --metadata deploy-rev=$(date +%s)
set -u
MD=http://metadata.google.internal/computeMetadata/v1/instance/attributes/deploy-rev
STATE=/opt/apps/.deployed-rev
while true; do
  rev="$(curl -fs -H 'Metadata-Flavor: Google' "$MD" || true)"
  if [ -n "$rev" ] && [ "$rev" != "$(cat "$STATE" 2>/dev/null || true)" ]; then
    # Always run the newest copy of the deploy script.
    script=/opt/apps/salonhub/deploy/gcp/app-deploy.sh
    [ -x "$script" ] || script="$(dirname "$0")/app-deploy.sh"
    # Run a copy: the deploy checks out new code, and bash must not read a file
    # that changes under it.
    copy="$(mktemp)"; cp "$script" "$copy"
    if bash "$copy"; then echo "$rev" > "$STATE"; else echo "$rev" > "$STATE.failed"; echo "$rev" > "$STATE"; fi
    rm -f "$copy"
  fi
  sleep 30
done
