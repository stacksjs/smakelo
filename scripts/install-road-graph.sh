#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 || $EUID -ne 0 ]]; then
  echo 'Usage: sudo bash scripts/install-road-graph.sh <market-profile> <artifact.tar.zst>' >&2
  exit 2
fi

project=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
source "$project/scripts/road-graph-runtime.sh"
slot=$1
spec=$(road_graph_slot "$slot")
read -r port profile coordinates <<< "$spec"
require_private_docker_ports
bundle=$(realpath -- "$2")
name=${bundle##*/}
if [[ ! "$name" =~ ^$slot-([0-9]{6})\.tar\.zst$ ]]; then
  echo "Expected a dated archive for $slot." >&2
  exit 2
fi
snapshot=${BASH_REMATCH[1]}
read -r digest checksum_name extra < "$bundle.sha256"
if [[ ! "$digest" =~ ^[0-9a-f]{64}$ || "$checksum_name" != "$name" || -n "$extra" ]]; then
  echo 'Invalid archive checksum file.' >&2
  exit 1
fi
root="/var/lib/tipami-road-routing/$slot"
unit="tipami-road-graph@$slot.service"
image=$(cat "$project/cloud/road-routing/osrm-image")
systemctl cat "$unit" >/dev/null
install -d -m 0755 "$root/releases"
exec 9>"$root/install.lock"
flock --exclusive 9
work=$(mktemp -d "$root/.install.XXXXXXXX")
release="$root/releases/$snapshot-$digest"
previous=
candidate=
switched=false

require_staging_space() {
  local requested=$1 step=$2 available
  available=$(df -B1 --output=avail -- "$work" | tail -n 1 | tr -d '[:space:]')
  if [[ ! "$available" =~ ^[0-9]+$ ]]; then
    echo "Could not determine free space for $slot." >&2
    return 1
  fi
  if ! awk -v available="$available" -v requested="$requested" 'BEGIN { exit !(available + 0 >= requested + 0) }'; then
    echo "Staging $slot requires $requested bytes for $step. $available bytes are available." >&2
    return 1
  fi
}

point_link_at() {
  ln -sfn -- "$2" "$work/$1"
  mv -Tf -- "$work/$1" "$root/$1"
}

serves_release() {
  local expected=$1 mounted
  mounted=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}' "tipami-road-$slot" 2>/dev/null) || return 1
  [[ "$mounted" == "$expected" ]] && probe_road_graph "http://127.0.0.1:$port" "$profile" "$coordinates"
}

start_service_at() {
  point_link_at current "$1" && systemctl restart "$unit" \
    && probe_road_graph "http://127.0.0.1:$port" "$profile" "$coordinates" \
    && serves_release "$1"
}

cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n "$candidate" ]]; then
    docker rm -f "$candidate" >/dev/null 2>&1 || true
  fi
  if [[ "$switched" == true && $status -ne 0 && $(readlink "$root/verified" || true) != "$release" ]]; then
    echo "The new graph was not healthy. Restoring $slot." >&2
    if [[ -n "$previous" ]]; then
      systemctl reset-failed "$unit" >/dev/null 2>&1 || true
      if ! start_service_at "$previous"; then
        echo "The previous $slot graph also failed its health check." >&2
      fi
    else
      systemctl disable --now "$unit" >/dev/null 2>&1 || true
      rm -f -- "$root/current"
    fi
  fi
  rm -rf -- "$work"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ -L "$root/verified" ]]; then
  previous=$(readlink -e "$root/verified")
  if [[ $(readlink "$root/current" || true) != "$previous" ]]; then
    start_service_at "$previous"
  fi
fi
if [[ -d "$release" ]] && ! printf '%s  %s\n' "$digest" "$bundle" | sha256sum --check --status; then
  echo "Archive checksum failed for $name." >&2
  exit 1
fi
if [[ "$previous" == "$release" ]] && serves_release "$release"; then
  echo "$slot already serves $snapshot."
  exit 0
fi

if [[ ! -d "$release" ]]; then
  bundle_bytes=$(stat -c %s -- "$bundle")
  require_staging_space "$bundle_bytes" 'the compressed archive'
  cp --reflink=auto -- "$bundle" "$work/archive.tar.zst"
  if ! printf '%s  %s\n' "$digest" "$work/archive.tar.zst" | sha256sum --check --status; then
    echo "Archive checksum failed for $name." >&2
    exit 1
  fi
  # Only accept the flat archive produced by Build road graphs. Reject links,
  # repeated names, and unexpected entries before extracting as root.
  LC_ALL=C tar --zstd -tvf "$work/archive.tar.zst" > "$work/archive-entries"
  block_bytes=$(stat -f -c %S -- "$work")
  if ! expanded_bytes=$(awk -v block="$block_bytes" '
    BEGIN { bytes = block }
    substr($1, 1, 1) == "d" && NF == 6 && $6 == "./" { next }
    substr($1, 1, 1) != "-" || NF != 6 || $3 !~ /^[0-9]+$/ || $6 !~ /^\.\/(manifest\.json|NOTICE|graph\.osrm\.[a-zA-Z_][a-zA-Z0-9_.]*)$/ || ++seen[$6] > 1 { invalid = 1; exit }
    { bytes += int(($3 + block - 1) / block) * block }
    END {
      if (invalid || !seen["./manifest.json"] || !seen["./NOTICE"]) exit 1
      printf "%.0f\n", bytes
    }
  ' "$work/archive-entries"); then
    echo 'Unexpected files in road graph archive.' >&2
    exit 1
  fi
  require_staging_space "$expanded_bytes" 'the extracted graph'
  mkdir "$work/extracted"
  tar --zstd --no-same-permissions --no-same-owner -xf "$work/archive.tar.zst" -C "$work/extracted"
  jq -e --arg market "${slot%-*}" --arg profile "$profile" --arg snapshot "$snapshot" --arg image "$image" '
    .market == $market and .profile == $profile and .snapshot == $snapshot and .image == $image and .algorithm == "mld"
  ' "$work/extracted/manifest.json" >/dev/null
  docker pull "$image"
  stage_road_graph "$image" "$work/extracted" "$work/staged"
  install -m 0644 "$work/extracted/manifest.json" "$work/extracted/NOTICE" "$work/staged/"
  chmod 0755 "$work/staged"
  chmod 0644 "$work/staged"/graph.osrm.*
  mv -- "$work/staged" "$release"
fi

image=$(jq -er '.image' "$release/manifest.json")
candidate=$(run_road_graph "$image" "$release" '' 65534:65534 -d)
address=$(docker port "$candidate" 5000/tcp)
if ! probe_road_graph "http://$address" "$profile" "$coordinates"; then
  echo "The candidate $slot graph failed its route check." >&2
  exit 1
fi
docker rm -f "$candidate" >/dev/null
candidate=

switched=true
systemctl enable "$unit"
start_service_at "$release"
point_link_at verified "$release"
switched=false
printf '%s now serves %s on http://127.0.0.1:%s.\n' "$slot" "$snapshot" "$port"
