#!/usr/bin/env bash
# Builds the production images and their handoff folder from this checkout: `make production` from the repository root.
#
#   release/production/<tag>/clinicle-production-<tag>.tar.gz   docker load -i this on the server
#                            deploy/                           the Compose files to run them with
#                            audit.txt, readable-first-party.txt, images.txt, SHA256SUMS
#
# ENGINES and GROK_VERSION (docker-bake.hcl) choose the engine CLIs in the server image; TAG overrides the tag.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."

version=$(sed -n 's/^  "version": "\([^"]*\)",$/\1/p' package.json)
revision=$(git rev-parse HEAD)
dirty=""
[ -z "$(git status --porcelain)" ] || dirty="-dirty"
export TAG=${TAG:-$version-${revision:0:12}$dirty}
export REVISION=$revision$dirty
# What the compiled app may carry besides modules (compile_app.py).
TRACKED_DATA=$(git -c core.quotePath=false ls-tree -r --name-only HEAD -- be/app/src | sed -n 's|^be/app/src/||p' | grep -v '\.py$')
export TRACKED_DATA
out=release/production/$TAG
archive=clinicle-production-$TAG.tar.gz
images=("clinicle-intelligence:$TAG" "clinicle-documents-production:$TAG" "clinicle-speech-production:$TAG")

echo "building $TAG"
docker buildx bake -f devops/deploy/production/docker-bake.hcl --load

rm -rf "$out"
mkdir -p "$out/deploy/production" "$out/deploy/local" "$out/deploy/milvus"
echo "saving $archive"
docker save "${images[@]}" | gzip -1 > "$out/$archive"

echo "checking every layer"
python3 devops/deploy/production/audit_image.py "$out/$archive" "$out"

cp devops/deploy/compose.yaml devops/deploy/docker-compose.yml devops/deploy/compose.desktops.yaml devops/deploy/Caddyfile "$out/deploy/"
cp devops/deploy/local/Caddyfile "$out/deploy/local/"
cp devops/deploy/milvus/*.yaml "$out/deploy/milvus/"
cp devops/deploy/production/compose.*.yaml "$out/deploy/production/"
cp devops/deploy/production/HANDOFF.md "$out/"
printf 'CLINICLE_IMAGE=%s\nCLINICLE_DOCUMENTS_IMAGE=%s\nOMB_SPEECH_IMAGE=%s\n' "${images[@]}" > "$out/deploy/images.env"
docker image inspect --format '{{index .RepoTags 0}} {{.Id}} {{.Size}} bytes {{.Os}}/{{.Architecture}}' "${images[@]}" > "$out/images.txt"
(cd "$out" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
echo "done: $out"
