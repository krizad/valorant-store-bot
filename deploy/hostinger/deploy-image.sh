#!/usr/bin/env bash
set -euo pipefail
umask 077

repo=ghcr.io/krizad/valorant-store-bot
digest=${1:-}
actor=${2:-}
actor_pattern='^[A-Za-z0-9_-]+(\[bot\])?$'
if [[ $# != 2 || ! "$digest" =~ ^sha256:[a-f0-9]{64}$ || ! "$actor" =~ $actor_pattern ]]; then
    echo "Usage: deploy-image.sh sha256:DIGEST GITHUB_ACTOR (registry token on stdin)" >&2
    exit 2
fi

cd /etc/valorant-store-bot
test -f .env
test -d data
exec 9>.deploy.lock
flock -x 9

export DOCKER_CONFIG
DOCKER_CONFIG=$(mktemp -d)
trap 'rm -rf -- "$DOCKER_CONFIG"; rm -f -- .release.next' EXIT

compose() {
    docker compose --file compose.yaml "$@"
}

export BOT_IMAGE="$repo@$digest"
printf '%s\n' "$BOT_IMAGE" > .release.next
docker login ghcr.io --username "$actor" --password-stdin >/dev/null
compose pull bot

if compose up -d --wait --wait-timeout 150 --pull never bot; then
    mv -f .release.next .release
    exit 0
fi

echo "Release did not become healthy." >&2
if [[ -s .release ]]; then
    BOT_IMAGE=$(<.release)
    compose up -d --wait --wait-timeout 150 --pull never bot
    echo "Restored previous image." >&2
else
    compose stop bot
fi
exit 1
