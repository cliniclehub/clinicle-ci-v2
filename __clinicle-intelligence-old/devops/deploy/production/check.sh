#!/usr/bin/env bash
# `make production-check`: builds the production images and smoke-tests them. Run it before every merge into main.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../../.."
export TAG=${TAG:-check-$(git rev-parse --short=12 HEAD)}
devops/deploy/production/build.sh
python3 devops/deploy/production/smoke.py "$TAG"
