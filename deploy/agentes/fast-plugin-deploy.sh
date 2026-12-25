#!/usr/bin/env bash
# Fast deploy for commits that only touch the agent-evals plugin: rebuilds the
# plugin on top of the last full image instead of rebuilding ~16 GB, then hands
# over to the normal blue/green script (same checks, same rollback).
#   sudo ./fast-plugin-deploy.sh <full-sha> [--build-only]
# Anything else in the diff (server, UI, dependencies) is refused: do the full build.
set -euo pipefail

SHA="$1"
MODE="${2:-deploy}"
SRC=/opt/paperclip-lab/src-evals
SWAP=/opt/paperclip-lab/bluegreen-upstream.sh
IMAGE="paperclip:evals-${SHA:0:10}-fast"
PLUGIN=packages/plugins/plugin-agent-evals
CORE=packages/agent-evals-core
START=$(date +%s)

die() { echo "REFUSED: $*" >&2; exit 2; }
git_src() { git -c safe.directory="$SRC" -C "$SRC" "$@"; }
label() { docker image inspect paperclip:upstream --format "{{index .Config.Labels \"$1\"}}" 2>/dev/null || true; }

[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || die "give the full commit sha"
git_src cat-file -e "$SHA^{commit}" 2>/dev/null || git_src fetch -q origin evals/main
git_src cat-file -e "$SHA^{commit}" 2>/dev/null || die "commit $SHA not found on evals/main"

# Always stack on the last FULL image, so layers never pile up across fast deploys.
BASE_IMAGE="$(label paperclip.full-image)"
BASE_SHA="$(label paperclip.full-sha)"
if [[ -z "$BASE_IMAGE" || -z "$BASE_SHA" ]]; then
  BASE_SHA="$(curl -fsS http://127.0.0.1:3101/api/health | sed -E 's/.*"commit":"([0-9a-f]+)".*/\1/')"
  BASE_IMAGE="paperclip:full-${BASE_SHA:0:10}"
  docker tag paperclip:upstream "$BASE_IMAGE"
fi
docker image inspect "$BASE_IMAGE" >/dev/null 2>&1 || die "base image $BASE_IMAGE is gone; do the full build"
git_src merge-base --is-ancestor "$BASE_SHA" "$SHA" || die "$SHA does not descend from the full build $BASE_SHA"

OTHER="$(git_src diff --name-only --no-renames "$BASE_SHA" "$SHA" \
  | grep -vE "^($PLUGIN/|$CORE/src/|deploy/agentes/|doc/)" || true)"
MANIFESTS="$(git_src diff --name-only --no-renames "$BASE_SHA" "$SHA" -- "$PLUGIN/package.json" "$CORE/package.json")"
[[ -z "$OTHER$MANIFESTS" ]] || die "these need the full build:"$'\n'"$OTHER$MANIFESTS"

CTX="$(mktemp -d)"
trap 'rm -rf "$CTX"' EXIT
git_src archive "$SHA" "$PLUGIN" "$CORE/src" | tar -x -C "$CTX"
cat > "$CTX/Dockerfile" <<'D'
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
ARG PLUGIN=packages/plugins/plugin-agent-evals
ARG CORE=packages/agent-evals-core
USER node
# Deleted files must not survive from the base image.
RUN find "$PLUGIN" -mindepth 1 -maxdepth 1 ! -name node_modules -exec rm -rf {} + && rm -rf "$CORE/src"
COPY --chown=node:node . /app/
RUN cd "$PLUGIN" && node ./esbuild.config.mjs \
  && test -f dist/worker.js && test -f dist/manifest.js && test -f dist/ui/index.js
USER root
ARG SHA
ARG BASE_IMAGE
ARG BASE_SHA
ENV PAPERCLIP_BUILD_COMMIT=${SHA}
LABEL paperclip.full-image=${BASE_IMAGE} paperclip.full-sha=${BASE_SHA}
D
mv "$CTX/Dockerfile" "$CTX.Dockerfile"
trap 'rm -rf "$CTX" "$CTX.Dockerfile"' EXIT
docker build -q -f "$CTX.Dockerfile" --build-arg BASE_IMAGE="$BASE_IMAGE" --build-arg BASE_SHA="$BASE_SHA" --build-arg SHA="$SHA" -t "$IMAGE" "$CTX" >/dev/null
echo "built $IMAGE on $BASE_IMAGE in $(( $(date +%s) - START )) s"
[[ "$MODE" == "--build-only" ]] && exit 0

# A restart kills a running eval, and it has already spent money.
BUSY="$(docker exec pc-upstream-db-1 psql -U paperclip -d paperclip -Atc \
  "select count(*) from plugin_agent_evals_1a9341c5d7.eval_runs where status in ('queued','running');")"
[[ "$BUSY" == "0" ]] || die "$BUSY eval run(s) queued or running; image $IMAGE is ready, deploy when they end"

"$SWAP" "$IMAGE" "$SHA"
echo "fast deploy took $(( $(date +%s) - START )) s"
