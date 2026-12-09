#!/usr/bin/env bash
# Creates the Google Cloud server that runs SalonHub and Shifain side by side
# (the same Docker Compose stack as DEPLOYMENT.md, on Compute Engine).
#
# Run it in Google Cloud Shell (console.cloud.google.com → the >_ icon, top right):
#
#   git clone https://github.com/carohitkataria/SalonApp4.1.git
#   cd SalonApp4.1 && git checkout claude/gcp-hosting   # until this branch is merged
#   bash deploy/gcp/create-server.sh
#
# Safe to run again: whatever already exists is left alone.
# Override any default with an environment variable, e.g. MACHINE=e2-medium bash deploy/gcp/create-server.sh
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-$(gcloud config get-value project 2>/dev/null || true)}"
if [ -z "$PROJECT_ID" ]; then
  echo "No project selected. Run:  gcloud config set project YOUR_PROJECT_ID   and try again."
  exit 1
fi
REGION="${REGION:-asia-south1}"          # Mumbai, next to both MongoDB Atlas clusters
ZONE="${ZONE:-asia-south1-a}"
NAME="${NAME:-salonhub-shifain}"
MACHINE="${MACHINE:-e2-small}"           # 2 vCPU (shared), 2 GB; swap covers builds
DISK_GB="${DISK_GB:-30}"
SNAPSHOTS="${SNAPSHOTS:-false}"         # true: daily disk snapshots kept 7 days (costs extra)
AUTO_DEPLOY="${AUTO_DEPLOY:-false}"     # true: the server deploys itself (settings from Secret Manager)
SALONHUB_BRANCH="${SALONHUB_BRANCH:-main}"
SHIFAIN_BRANCH="${SHIFAIN_BRANCH:-main}"
HERE="$(cd "$(dirname "$0")" && pwd)"

gcloud config set project "$PROJECT_ID" >/dev/null
echo "== Project $PROJECT_ID · zone $ZONE · $MACHINE · ${DISK_GB} GB disk"

echo "== Turning on Compute Engine (first time takes a minute)"
gcloud services enable compute.googleapis.com secretmanager.googleapis.com

echo "== Let the server read its settings from Secret Manager"
NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member "serviceAccount:${NUMBER}-compute@developer.gserviceaccount.com" \
  --role roles/secretmanager.secretAccessor --condition=None >/dev/null

echo "== Static IP address"
if ! gcloud compute addresses describe "$NAME-ip" --region "$REGION" >/dev/null 2>&1; then
  gcloud compute addresses create "$NAME-ip" --region "$REGION" --network-tier PREMIUM
fi
IP="$(gcloud compute addresses describe "$NAME-ip" --region "$REGION" --format='value(address)')"

echo "== Firewall: HTTP and HTTPS in (SSH is already open on the default network)"
if ! gcloud compute firewall-rules describe allow-web >/dev/null 2>&1; then
  gcloud compute firewall-rules create allow-web \
    --network default --direction INGRESS --source-ranges 0.0.0.0/0 \
    --allow tcp:80,tcp:443,udp:443 --target-tags web \
    --description "HTTP and HTTPS for Caddy (SalonHub + Shifain)"
fi

if [ "$SNAPSHOTS" = true ]; then
echo "== Daily disk snapshots, kept 7 days (a whole-server backup)"
if ! gcloud compute resource-policies describe "$NAME-daily" --region "$REGION" >/dev/null 2>&1; then
  gcloud compute resource-policies create snapshot-schedule "$NAME-daily" \
    --region "$REGION" --daily-schedule --start-time 21:00 \
    --max-retention-days 7 --on-source-disk-delete keep-auto-snapshots
fi
fi

echo "== The server"
if ! gcloud compute instances describe "$NAME" --zone "$ZONE" >/dev/null 2>&1; then
  gcloud compute instances create "$NAME" \
    --zone "$ZONE" --machine-type "$MACHINE" \
    --image-family ubuntu-2404-lts-amd64 --image-project ubuntu-os-cloud \
    --boot-disk-size "${DISK_GB}GB" --boot-disk-type pd-balanced \
    --address "$IP" --network-tier PREMIUM --tags web \
    --shielded-secure-boot --shielded-vtpm --shielded-integrity-monitoring \
    --scopes cloud-platform \
    --metadata "auto-deploy=$AUTO_DEPLOY,salonhub-branch=$SALONHUB_BRANCH,shifain-branch=$SHIFAIN_BRANCH" \
    --metadata-from-file startup-script="$HERE/startup.sh"
  if [ "$SNAPSHOTS" = true ]; then
    gcloud compute disks add-resource-policies "$NAME" --zone "$ZONE" --resource-policies "$NAME-daily"
  fi
else
  echo "   $NAME already exists; leaving it as it is."
fi

cat <<EOF

Done. The server is starting and installs Docker by itself (about 3 minutes).

  Static IP:  $IP      ← use this for the DNS records and Atlas (if you ever restrict IPs)

Next (DEPLOY_GCP.md, step 3): open the SSH window with
  gcloud compute ssh $NAME --zone $ZONE
or Compute Engine → VM instances → SSH.
EOF
