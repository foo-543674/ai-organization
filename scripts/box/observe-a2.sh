#!/bin/sh
# Observe which of the Organization's box guards must be relaxed for the push gate to run inside
# the box (plan step a2 in docs/plan/mvp-loop-skeleton.md; .contexts/decision-requests.md DR-0010
# and DR-0009). Run it on the host, where the boxes run, from a checkout of this repository:
#
#   scripts/box/observe-a2.sh [result-file]
#
# This file runs on the owner's host with the owner's permissions, but it is not protected
# (.github/CODEOWNERS) and ./dev does not mount it read-only, so code run by ./dev could change it.
# Run it only from a clean checkout of the reviewed commit, with no ./dev run in between:
#   git switch --detach <reviewed commit> && test -z "$(git status --porcelain)" && scripts/box/observe-a2.sh
#
# Needs git, Docker and Docker Compose 2.24.4 or later (the overrides use the !override tag; the
# script stops on an older Compose). Compare the "guards applied" column of the result with each
# override: if a guard is missing there, that variant did not run as named.
# NOTE: unverified. Not run yet on any host. Building the observation image FROM a tag that exists
# only locally works with the default docker build driver; a buildx docker-container driver would
# try to pull it and fail (the failure is written to the result). systempaths=unconfined is taken
# from Docker's documentation of --security-opt and not tried here.
#
# Risk taken by running it (what each variant relaxes, and as whom the gate's code runs there; the
# gate runs this repository's tests and the npm dependencies, and in the podman form a nested
# container):
#   v0-base       nothing relaxed                                   root and observer
#   v1-seccomp    no seccomp profile                                root and observer
#   v2-proc       + no AppArmor, /proc and /sys not masked          observer only
#   v3-userns     + no no-new-privileges (setuid works), /dev/fuse  observer only
#   v4-sys-admin  + CAP_SYS_ADMIN for the box's root                observer only; not run unless
#                                                                   named in A2_OBSERVE_VARIANTS
# The box's root is the host's UID 0. Root without seccomp, AppArmor and the /proc masks, or with
# CAP_SYS_ADMIN, is a known starting point for escaping to the host, so code is run as root only in
# v0 and v1. In v2-v4 the code runs as observer; it would first have to become root in the box
# (in v3 and v4 through a setuid program, since no-new-privileges is off).
#
# What it does:
#   1. Builds the box image from docker/box.Dockerfile (target box) as localhost/aiorg-box:a2-observe
#      (not the :dev tag a running box may use), and the observation image
#      scripts/box/a2-observe/observe.Dockerfile on top of it (the box image plus rootless Podman
#      and the dev image's tools) as localhost/aiorg-box-observe:a2.
#   2. For each variant scripts/box/a2-observe/v*.yaml (a compose override on top of
#      docker/box.compose.yaml, which is not changed), starts a box as the compose project
#      aiorg-a2-observe-<variant> with the fake agents and an empty environment file. It records
#      the guards Docker applied (SecurityOpt, CapAdd, Devices) and whether the box's startup
#      isolation check passed. Then it clones this checkout's HEAD (and origin/main, which the push
#      gate compares against) into the box from a git bundle and runs the push gate there in two
#      forms, each as two users:
#        direct  ./dev check push as a process of the box (AIORG_IN_DEV_IMAGE=1)
#        podman  podman info, then AIORG_CONTAINER_ENGINE=podman ./dev check push (./dev pulls the
#                dev image from the registry or builds it, and runs the gate in a nested container)
#        users   root (the user the box's server runs as; only in v0 and v1, see above) and
#                observer (UID 61100, standing in for an agent user)
#      Each run starts from an empty environment (env -i), not the box server's. As root, the
#      gate's agent-user integration tests use UIDs 61000-61003, which the running box's server
#      also uses (its pool is 61000-61007), so a failure in a root run need not come from a guard.
#   3. Writes everything to one file (default .cache/a2-observe/result-<UTC time>.md) and, after
#      each variant, removes that box's containers and network. Volumes are kept
#      (aiorg-a2-observe-<variant>_storage); so are the two images.
#
# It reads no secrets and needs no real credential: the box gets config/box-fake-agents.example.json
# and an empty environment file. It prints no environment variables. The push gate in the box
# reaches the network (the npm registry, and the dev image's registry in the podman form), as it
# would in step a2.
#
# Environment:
#   A2_OBSERVE_VARIANTS  variants to run, space separated (default: v0-base v1-seccomp v2-proc v3-userns)
#   A2_OBSERVE_TIMEOUT   seconds allowed for each run of the push gate (default 2700)
#   A2_OBSERVE_PORT      loopback port of the observation boxes (default 18787)
set -eu

die() {
  printf 'observe-a2: %s\n' "$*" >&2
  exit 1
}

progress() {
  printf 'observe-a2: %s\n' "$*" >&2
}

root=$(cd "$(dirname "$0")/../.." && pwd -P)
cd "$root"
dir=scripts/box/a2-observe
[ -f docker/box.compose.yaml ] || die "docker/box.compose.yaml was not found under $root"
command -v docker >/dev/null 2>&1 || die "docker was not found"
git rev-parse --verify -q refs/remotes/origin/main >/dev/null || die "origin/main is missing; run git fetch first"
compose_version=$(docker compose version --short 2>/dev/null) || die "docker compose was not found"
# Compare major.minor.patch numerically: !override needs 2.24.4 or later.
if ! printf '%s\n' "${compose_version#v}" | awk -F. '{ exit !(($1 > 2) || ($1 == 2 && $2 > 24) || ($1 == 2 && $2 == 24 && $3 + 0 >= 4)) }'; then
  die "docker compose $compose_version is older than 2.24.4 (the overrides need !override)"
fi

variants=${A2_OBSERVE_VARIANTS:-v0-base v1-seccomp v2-proc v3-userns}
for variant in $variants; do
  [ -f "$dir/$variant.yaml" ] || die "unknown variant: $variant"
done
timeout_seconds=${A2_OBSERVE_TIMEOUT:-2700}
port=${A2_OBSERVE_PORT:-18787}
box_path=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
box_image=localhost/aiorg-box:a2-observe
observe_image=localhost/aiorg-box-observe:a2

result=${1:-.cache/a2-observe/result-$(date -u +%Y%m%dT%H%M%SZ).md}
mkdir -p "$(dirname "$result")"

work=$(mktemp -d)
: >"$work/empty.env"
: >"$work/boxes"
: >"$work/runs"
: >"$work/details"
AIORG_BOX_SECRETS="$work/empty.env"
AIORG_BOX_CONFIG="$root/config/box-fake-agents.example.json"
AIORG_BOX_PORT=$port
AIORG_ORGANIZATION_ID=a2-observe
export AIORG_BOX_SECRETS AIORG_BOX_CONFIG AIORG_BOX_PORT AIORG_ORGANIZATION_ID

project=
variant=
compose() {
  docker compose -f docker/box.compose.yaml -f "$dir/$variant.yaml" -p "$project" "$@"
}

take_down() {
  if [ -n "$project" ]; then
    progress "$variant: removing the box (the volume is kept)"
    compose down --remove-orphans >/dev/null 2>&1 || progress "$variant: removing the box failed"
    project=
  fi
}

write_result() {
  {
    printf '# a2 observation\n\n'
    printf -- '- time (UTC): %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf -- '- commit: %s (origin/main %s)\n' "$(git rev-parse HEAD)" "$(git rev-parse refs/remotes/origin/main)"
    printf -- '- docker: %s\n' "$(docker version --format '{{.Server.Version}}' 2>&1 || true)"
    printf -- '- compose: %s\n' "$(docker compose version --short 2>&1 || true)"
    printf -- '- host: %s\n' "$(docker info --format '{{.OperatingSystem}} / kernel {{.KernelVersion}} / {{json .SecurityOptions}}' 2>&1 || true)"
    printf -- '- variants: %s\n' "$variants"
    printf -- '- root runs only in v0-base and v1-seccomp. A root run of the gate uses UIDs 61000-61003, which the running box server also uses, so a root failure need not come from a guard.\n'
    printf -- '- check that "guards applied" matches each override in %s; if not, that variant did not run as named.\n\n' "$dir"
    printf '## Boxes\n\n'
    printf '| variant | started | isolation check | guards applied |\n'
    printf '| --- | --- | --- | --- |\n'
    cat "$work/boxes"
    printf '\n## Runs\n\n'
    printf '| variant | form | user | exit | seconds |\n'
    printf '| --- | --- | --- | --- | --- |\n'
    cat "$work/runs"
    printf '\n## Details\n\n'
    cat "$work/details"
  } >"$result"
}

cleanup() {
  status=$?
  take_down
  write_result || status=1
  rm -f "$work/empty.env" "$work/repo.bundle" "$work/out" "$work/boxes" "$work/runs" "$work/details"
  rmdir "$work" 2>/dev/null || true
  printf 'observe-a2: result written to %s\n' "$result" >&2
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP

# Runs a command with its output in $work/out and returns its exit status.
capture() {
  if "$@" >"$work/out" 2>&1; then
    return 0
  else
    return $?
  fi
}

detail() {
  printf '%s\n' "$@" >>"$work/details"
}

# Appends the output of the last capture to the details: lines that look like errors, then the tail.
detail_output() {
  title=$1
  status=$2
  seconds=$3
  detail "### $title" "" "- exit: $status" "- seconds: $seconds" ""
  if [ "$status" -ne 0 ]; then
    detail "Lines that look like errors (first 15):" "" '```'
    grep -iE 'error|denied|not permitted|permission|failed|cannot|unsupported|invalid' "$work/out" |
      head -n 15 >>"$work/details" || true
    detail '```' ""
  fi
  detail "Last 30 lines:" "" '```'
  tail -n 30 "$work/out" >>"$work/details"
  detail '```' ""
}

# --- images and the repository bundle ----------------------------------------------------------
progress "building $box_image"
if ! capture docker build -t "$box_image" --target box -f docker/box.Dockerfile .; then
  detail_output "build $box_image" 1 0
  die "building the box image failed (see $result)"
fi
progress "building $observe_image"
if ! capture docker build -t "$observe_image" --build-arg "BOX_IMAGE=$box_image" -f "$dir/observe.Dockerfile" "$dir"; then
  detail_output "build $observe_image" 1 0
  die "building the observation image failed (see $result)"
fi
git bundle create -q "$work/repo.bundle" HEAD refs/remotes/origin/main

# --- one box per variant -------------------------------------------------------------------------
run_gate() {
  # $1 form, $2 user, $3 home, then variable assignments and the command to run in the clone.
  # env -i drops the box server's environment (AIORG_CONFIG, AIORG_DB_PATH, PORT, ...), so the
  # gate sees only what is named here.
  form=$1
  user=$2
  home=$3
  shift 3
  started=$(date +%s)
  if capture compose exec -T --user "$user" -w "/box/a2-observe/$user/repo" box \
    timeout "$timeout_seconds" env -i "PATH=$box_path" "HOME=$home" "USER=$user" NO_COLOR=1 FORCE_COLOR=0 "$@"; then
    status=0
  else
    status=$?
  fi
  seconds=$(($(date +%s) - started))
  printf '| %s | %s | %s | %s | %s |\n' "$variant" "$form" "$user" "$status" "$seconds" >>"$work/runs"
  detail_output "$variant / $form / $user" "$status" "$seconds"
}

for variant in $variants; do
  project="aiorg-a2-observe-$variant"
  detail "## $variant" "" "Override: \`$dir/$variant.yaml\`" ""
  progress "$variant: starting the box"
  started=$(date +%s)
  if ! capture compose up -d --no-build; then
    printf '| %s | no (compose up failed) | - | - |\n' "$variant" >>"$work/boxes"
    detail_output "$variant / compose up" 1 $(($(date +%s) - started))
    take_down
    continue
  fi
  deadline=$(($(date +%s) + 120))
  listening=yes
  until compose logs box 2>/dev/null | grep -Fq 'ai-organization listening'; do
    if [ "$(date +%s)" -ge "$deadline" ]; then
      listening=no
      break
    fi
    sleep 1
  done
  compose logs --no-color box >"$work/out" 2>&1 || true
  if grep -Fq 'agent isolation check: ok' "$work/out"; then isolation=ok; else isolation=missing; fi
  container=$(compose ps -q box)
  guards=$(docker inspect --format 'SecurityOpt={{json .HostConfig.SecurityOpt}} CapAdd={{json .HostConfig.CapAdd}} Devices={{json .HostConfig.Devices}}' "$container" 2>&1 || true)
  printf '| %s | %s | %s | %s |\n' "$variant" "$listening" "$isolation" "\`$guards\`" >>"$work/boxes"
  if [ "$listening" = yes ] && [ "$isolation" = ok ]; then log_status=0; else log_status=1; fi
  detail_output "$variant / box log" "$log_status" $(($(date +%s) - started))
  if [ "$listening" = no ]; then
    take_down
    continue
  fi

  if ! capture compose cp "$work/repo.bundle" box:/tmp/a2-observe.bundle ||
    ! capture compose exec -T --user root box sh -c '
      set -eu
      chmod 0644 /tmp/a2-observe.bundle
      rm -rf /box/a2-observe
      mkdir -p /box/a2-observe/root /box/a2-observe/observer
      chown observer:observer /box/a2-observe/observer'; then
    detail_output "$variant / copy the repository" 1 0
    take_down
    continue
  fi

  # Code runs as root only where the box's root keeps seccomp, AppArmor and the /proc masks.
  case $variant in
    v0-base | v1-seccomp) users="root observer" ;;
    *) users=observer ;;
  esac
  for user in $users; do
    if [ "$user" = root ]; then home=/root; else home=/home/observer; fi
    # shellcheck disable=SC2016 # $1 is expanded by the shell in the box, not here.
    if ! capture compose exec -T --user "$user" -e "HOME=$home" box sh -c '
      set -eu
      git -c advice.detachedHead=false clone -q /tmp/a2-observe.bundle "$1"
      git -C "$1" fetch -q /tmp/a2-observe.bundle refs/remotes/origin/main:refs/remotes/origin/main
      git -C "$1" switch -q -c a2-observe' sh "/box/a2-observe/$user/repo"; then
      detail_output "$variant / clone as $user" 1 0
      continue
    fi
    progress "$variant: push gate as a box process, as $user"
    run_gate direct "$user" "$home" AIORG_IN_DEV_IMAGE=1 ./dev check push
    progress "$variant: podman info, as $user"
    run_gate podman-info "$user" "$home" podman info --format 'rootless={{.Host.Security.Rootless}} driver={{.Store.GraphDriverName}}'
    progress "$variant: push gate in the dev image under podman, as $user"
    run_gate podman "$user" "$home" AIORG_CONTAINER_ENGINE=podman ./dev check push
  done
  take_down
done
