#!/usr/bin/env bash
# The Python app's tests on Linux, in Docker, on synthetic data only: builds devops/deploy/python-test/Dockerfile from
# this checkout and runs pytest in it. With --smoke it then builds the server image, starts it with feature-notes on,
# and adds, lists and deletes a note in it.
#
#   devops/scripts/agent-app/python-tests-in-docker.sh [--memory 6g] [--minutes 90] [--smoke] [pytest paths...]
#   devops/scripts/agent-app/python-tests-in-docker.sh --memory 4g tests/unit tests/contract -k feature
#
# Paths are relative to be/app; with none, the whole suite runs. Pytest options go with them (after -- when one comes
# first). The smoke runs whether the tests passed or not, and either failing fails this script.
#
# Other containers on this Docker daemon are left alone. Each container started here has a name of its own, no network,
# nothing of the host's mounted and no published port; it ends itself after --minutes, even if this script is killed;
# and only those names are ever removed. Nothing starts unless Docker's VM has the memory limit plus 1 GiB free (its
# total, less what `docker stats` says running containers use). `docker build` is not held to the limit: the server
# image's web build alone may take 6 GiB (devops/deploy/Dockerfile). The images are kept (clinicle-pytest:<commit>,
# openmausbot:pyready-<commit>).
set -euo pipefail

usage="usage: python-tests-in-docker.sh [--memory 6g] [--minutes 90] [--smoke] [--] [pytest paths and options...]"
die() { echo "python-tests-in-docker: $*" >&2; exit 2; }

memory=6g
minutes=90
smoke=0
while [ $# -gt 0 ]; do
  case $1 in
    --memory) [ $# -ge 2 ] || die "$usage"; memory=$2; shift 2 ;;
    --minutes) [ $# -ge 2 ] || die "$usage"; minutes=$2; shift 2 ;;
    --smoke) smoke=1; shift ;;
    -h | --help) echo "$usage"; exit 0 ;;
    --) shift; break ;;
    -*) die "unknown option $1; $usage" ;;
    *) break ;;
  esac
done
[[ $memory =~ ^[1-9][0-9]*[mg]$ ]] || die "--memory is a whole number of m or g, such as 6g or 4096m: not '$memory'"
[[ $minutes =~ ^[1-9][0-9]*$ ]] || die "--minutes is a whole number: not '$minutes'"
gib=1073741824
case $memory in
  *g) limit=$((${memory%g} * gib)) ;;
  *m) limit=$((${memory%m} * 1048576)) ;;
esac

root=$(cd "$(dirname "$0")/../../.." && pwd)
commit=$(git -C "$root" rev-parse --short=12 HEAD)
unique="$(date +%s)-$$-$RANDOM"
tests_container="clinicle-pytest-$unique"
server_container="clinicle-pytest-smoke-$unique"
label=com.clinicle.role=python-test

started=""  # the names this run gave to containers: the only ones it removes
client=""   # the docker command under way
follower="" # the one following the smoke's server log
cleanup() {
  # The client first, so it creates nothing after the removal.
  if [ -n "$client" ]; then
    kill -9 "$client" 2>/dev/null || true
    wait "$client" 2>/dev/null || true
  fi
  local name said
  for name in $started; do
    # -v: with the unnamed volume the server image makes for its /data. --rm has usually taken the container already.
    said=$(docker rm -f -v "$name" 2>&1) || [[ $said == *"No such container"* ]] ||
      echo "python-tests-in-docker: could not remove $name (docker rm -f -v $name): $said" >&2
  done
  if [ -n "$follower" ]; then kill "$follower" 2>/dev/null || true; fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# Runs a docker command so that a signal to this script is acted on at once, not when the command ends.
attached() {
  local status=0
  "$@" &
  client=$!
  wait "$client" || status=$?
  client=""
  return "$status"
}

in_gib() { LC_ALL=C awk -v bytes="$1" -v gib="$gib" 'BEGIN { printf "%.2f GiB", bytes / gib }'; }

# Refuses to go on unless the VM has the limit and 1 GiB more free: other people's containers live in it. What cannot
# be read refuses too.
room_for_the_limit() {
  local total used
  total=$(docker info --format '{{.MemTotal}}') || die "cannot ask Docker how much memory it has"
  [[ $total =~ ^[1-9][0-9]*$ ]] || die "Docker did not say how much memory it has: '$total'"
  used=$(docker stats --no-stream --format '{{.MemUsage}}' | LC_ALL=C awk '
    BEGIN { size["B"] = 1; size["KiB"] = 1024; size["MiB"] = 1024 ^ 2; size["GiB"] = 1024 ^ 3; size["TiB"] = 1024 ^ 4 }
    { unit = $1; sub(/^[0-9.]+/, "", unit)
      if ($1 !~ /^[0-9]/ || !(unit in size)) bad = 1; else used += ($1 + 0) * size[unit] }
    END { if (bad) exit 1; printf "%.0f", used }') || die "cannot read what the running containers use (docker stats)"
  [ $((total - used)) -ge $((limit + gib)) ] ||
    die "not starting: Docker's VM has $(in_gib $((total - used))) free of $(in_gib "$total"), and a $memory limit" \
      "needs $(in_gib $((limit + gib)))"
}

# What became of a container's run, by its exit status.
report() {
  case $1 in
    0) echo "python-tests-in-docker: $2 passed" ;;
    124) echo "python-tests-in-docker: FAILED: $2 ran past the limit of $minutes minutes" >&2 ;;
    137) echo "python-tests-in-docker: FAILED: $2 was killed: past the $memory memory or the time limit" >&2 ;;
    *) echo "python-tests-in-docker: FAILED: $2 exited with status $1" >&2 ;;
  esac
}

seconds=$((minutes * 60))
held_to_the_limit=(--rm --init --label "$label" --network none --memory "$memory" --memory-swap "$memory")

room_for_the_limit
attached docker build -f "$root/devops/deploy/python-test/Dockerfile" -t "clinicle-pytest:$commit" "$root" ||
  die "the test image did not build"

room_for_the_limit
started=$tests_container
status=0
# SIGINT at the limit, so pytest still prints what ran; SIGKILL a minute later.
attached docker run "${held_to_the_limit[@]}" --name "$tests_container" "clinicle-pytest:$commit" \
  timeout --signal=INT --kill-after=60 "$seconds" python -m pytest -q -p no:cacheprovider "$@" || status=$?
report "$status" "pytest"

if [ "$smoke" = 1 ]; then
  room_for_the_limit
  attached docker build -f "$root/devops/deploy/Dockerfile" -t "openmausbot:pyready-$commit" "$root" ||
    die "the server image did not build"

  # Run inside the container, as this machine's owner: no port is published.
  read -r -d '' smoke_js <<'JS' || true
const call = async (method, path, body) => {
  const response = await fetch(`http://127.0.0.1:8799${path}`, { method, signal: AbortSignal.timeout(15_000),
    ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${text.slice(0, 500)}`);
  console.log(`${method} ${path} ${response.status}`);
  return JSON.parse(text);
};
const check = (ok, what) => { if (!ok) throw new Error(what); };
(async () => {
  const until = Date.now() + 120_000;
  let health;
  while (!health) {
    try { health = await call("GET", "/api/python/health"); } catch (error) {
      if (Date.now() > until) throw error;
      await new Promise((done) => setTimeout(done, 2_000));
    }
  }
  check(health.python.startsWith("3.13."), `the app runs Python ${health.python}, not 3.13`);
  const text = "synthetic smoke note";
  const listed = async () => (await call("GET", "/api/features/notes")).notes;
  const { note } = await call("POST", "/api/features/notes", { text });
  check((await listed()).some((kept) => kept.id === note.id && kept.text === text), "the added note is not listed");
  check((await call("DELETE", `/api/features/notes/${note.id}`)).ok === true, "the delete did not answer ok");
  check(!(await listed()).some((kept) => kept.id === note.id), "the deleted note is still listed");
  console.log(`Python ${health.python}: a note was added, listed and deleted`);
})().catch((error) => { console.error(error.message); process.exit(1); });
JS

  room_for_the_limit
  started="$started $server_container"
  smoke_status=0
  attached docker run -d "${held_to_the_limit[@]}" --name "$server_container" \
    -e OMB_PYTHON_APP=1 -e OMB_PYTHON_ROUTES=feature-notes "openmausbot:pyready-$commit" \
    timeout --kill-after=30 "$seconds" node dist-server/server-launcher.js || smoke_status=$?
  if [ "$smoke_status" = 0 ]; then
    # Followed as it is written: --rm takes the log away with a server that stops.
    docker logs --follow "$server_container" >&2 &
    follower=$!
    attached docker exec "$server_container" node -e "$smoke_js" || smoke_status=$?
  fi
  report "$smoke_status" "the server image's smoke"
  [ "$status" != 0 ] || status=$smoke_status
fi

exit "$status"
