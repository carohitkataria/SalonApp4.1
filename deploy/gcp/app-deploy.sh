#!/usr/bin/env bash
# One deployment of SalonHub + Shifain on the Google Cloud server, run as root
# by app-deployer.sh. Nobody has to log in:
#   1. check out the branches named in the instance metadata (default: main),
#   2. write the four settings files from Secret Manager,
#   3. build and restart with deploy/update.sh,
#   4. report each step, and a final health check, on the serial console
#      (read it with: gcloud compute instances get-serial-port-output salonhub-shifain).
set -uo pipefail

APPS=/opt/apps
MD=http://metadata.google.internal/computeMetadata/v1
meta() { curl -fs -H "Metadata-Flavor: Google" "$MD/$1"; }
log() {
  local line="[app-deploy] $(date -u +%FT%TZ) $*"
  echo "$line"
  echo "$line" > /dev/ttyS0 2>/dev/null || true
}
fail() { log "FAILED: $*"; exit 1; }

SALONHUB_BRANCH="$(meta instance/attributes/salonhub-branch || echo main)"
SHIFAIN_BRANCH="$(meta instance/attributes/shifain-branch || echo main)"
PROJECT="$(meta project/project-id)" || fail "no project id from metadata"

checkout() { # repo-url dir branch
  local url="$1" dir="$2" branch="$3"
  [ -d "$dir/.git" ] || git clone -q "$url" "$dir" || fail "clone $url"
  git -C "$dir" fetch -q origin "$branch" || fail "fetch $branch in $dir"
  git -C "$dir" checkout -q -B "$branch" --track "origin/$branch" 2>/dev/null \
    || git -C "$dir" checkout -q -B "$branch" "origin/$branch" || fail "checkout $branch in $dir"
  git -C "$dir" branch -q --set-upstream-to="origin/$branch" "$branch" 2>/dev/null || true
  git -C "$dir" reset -q --hard "origin/$branch"
  log "$dir at $branch $(git -C "$dir" rev-parse --short HEAD)"
}

mkdir -p "$APPS"
checkout https://github.com/carohitkataria/SalonApp4.1.git "$APPS/salonhub" "$SALONHUB_BRANCH"
checkout https://github.com/carohitkataria/shifain.git "$APPS/shifain" "$SHIFAIN_BRANCH"

# Settings files from Secret Manager, using the server's own service account.
TOKEN="$(meta instance/service-accounts/default/token | python3 -c 'import sys,json; print(json.load(sys.stdin)["access_token"])')" \
  || fail "no access token (does the VM have the cloud-platform scope?)"
secret() { # name -> stdout
  curl -fs -H "Authorization: Bearer $TOKEN" \
    "https://secretmanager.googleapis.com/v1/projects/$PROJECT/secrets/$1/versions/latest:access" \
    | python3 -c 'import sys,json,base64; sys.stdout.write(base64.b64decode(json.load(sys.stdin)["payload"]["data"]).decode())'
}
umask 077
write_secret() { # name file
  local tmp; tmp="$(mktemp)"
  if secret "$1" > "$tmp" && [ -s "$tmp" ]; then mv "$tmp" "$2"; log "settings: $1 -> $2"; else rm -f "$tmp"; fail "secret $1 is missing or unreadable"; fi
}
write_secret salonhub-root-env     "$APPS/salonhub/.env"
write_secret shifain-env           "$APPS/shifain/.env"
# SalonHub's own settings may not be stored yet. Until they are, run Shifain
# alone: SalonHub's backend is neither built nor started.
SALONHUB=yes
for pair in salonhub-backend-env:backend/.env salonhub-frontend-env:frontend/.env; do
  name="${pair%%:*}"; file="$APPS/salonhub/${pair#*:}"; tmp="$(mktemp)"
  if secret "$name" > "$tmp" 2>/dev/null && [ -s "$tmp" ]; then mv "$tmp" "$file"; log "settings: $name -> $file"
  else rm -f "$tmp"; SALONHUB=no; log "settings: $name not stored yet"; fi
done
if [ "$SALONHUB" = no ]; then
  # Compose needs the file to exist even for a service it does not start.
  [ -f "$APPS/salonhub/backend/.env" ] || : > "$APPS/salonhub/backend/.env"
fi
umask 022

if [ "$SALONHUB" = yes ]; then
  log "building and starting everything (the first build takes ~15 minutes)"
  build() { cd "$APPS/salonhub" && ./deploy/update.sh; }
else
  log "SalonHub settings missing: building and starting Shifain only"
  build() {
    cd "$APPS/salonhub" || return 1
    docker compose build shifain && docker compose build web \
      && docker compose up -d --no-deps shifain web && docker image prune -f >/dev/null
  }
fi
if ! build > /var/log/app-deploy-build.log 2>&1; then
  tail -n 30 /var/log/app-deploy-build.log | while IFS= read -r l; do log "build: $l"; done
  fail "build or start failed (full log: /var/log/app-deploy-build.log)"
fi
(cd "$APPS/salonhub" && docker compose ps --format '{{.Service}} {{.State}}') | while IFS= read -r l; do log "service: $l"; done

# Health checks through Caddy on this machine (HTTPS needs DNS to point here first).
set -a; . "$APPS/salonhub/.env"; set +a
check() { # host path
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 --resolve "$1:443:127.0.0.1" "https://$1$2" || true)"
  log "health https://$1$2 -> ${code:-no answer}"
}
sleep 20
[ "$SALONHUB" = yes ] && [ -n "${DOMAIN:-}" ] && check "$DOMAIN" /health
[ -n "${SHIFAIN_DOMAIN:-}" ] && check "$SHIFAIN_DOMAIN" /api/health
log "DONE"
