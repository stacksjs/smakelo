#!/usr/bin/env bash
set -euo pipefail

# Run on a disposable Linux host with systemd and the pinned OSRM fixture built by CI.
fixture=$(realpath -- "${1:?Specify the directory with the staged OSRM fixture}")
project=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
source "$project/scripts/road-graph-runtime.sh"
image=$(cat "$project/cloud/road-routing/osrm-image")
slot=los-angeles-car
unit="tipami-road-graph@$slot.service"
root="/var/lib/tipami-road-routing/$slot"
rejection="/etc/systemd/system/$unit.d/reject-candidate.conf"
spec=$(road_graph_slot "$slot")
read -r port profile coordinates <<< "$spec"

test ! -e /opt/tipami-road-routing
test ! -e "$root"
test ! -e /etc/systemd/system/tipami-road-graph@.service
test ! -e "$(dirname "$rejection")"
work=$(mktemp -d)
cleanup() {
  sudo systemctl disable --now "$unit" >/dev/null 2>&1 || true
  if mountpoint -q "$root"; then
    sudo umount "$root"
  fi
  sudo rm -rf -- /opt/tipami-road-routing "$root" "/etc/systemd/system/$unit.d"
  sudo rm -f -- /etc/systemd/system/tipami-road-graph@.service
  sudo systemctl daemon-reload
  rm -rf -- "$work"
}
trap cleanup EXIT

sudo install -D -m 0644 "$project/scripts/road-graph-runtime.sh" /opt/tipami-road-routing/scripts/road-graph-runtime.sh
sudo install -D -m 0644 "$project/scripts/serve-road-graph.sh" /opt/tipami-road-routing/scripts/serve-road-graph.sh
sudo install -m 0644 "$project/cloud/road-routing/tipami-road-graph@.service" /etc/systemd/system/
sudo systemctl daemon-reload

package_fixture() {
  local snapshot=$1 archive="$slot-$1.tar.zst"
  jq -n --arg snapshot "$snapshot" --arg image "$image" \
    '{market:"los-angeles", profile:"car", algorithm:"mld", snapshot:$snapshot, image:$image}' > "$work/source/manifest.json"
  tar --zstd -cf "$work/$archive" -C "$work/source" .
  (cd "$work" && sha256sum "$archive" > "$archive.sha256")
}

mkdir "$work/source"
cp -- "$fixture"/graph.osrm.* "$work/source"
cp -- "$project/cloud/road-routing/NOTICE" "$work/source"
package_fixture 261128
package_fixture 261129
package_fixture 261130
printf 'trailing data\n' >> "$work/$slot-261130.tar.zst"

archive="$work/$slot-261128.tar.zst"
block=$(stat -f -c %S -- "$work")
sudo install -d "$root"
sudo mount -t tmpfs -o "size=$block" tmpfs "$root"
sudo dd if=/dev/zero of="$root/filler" bs="$block" count=1 status=none
expect_capacity_failure() {
  local step=$1
  if sudo bash "$project/scripts/install-road-graph.sh" "$slot" "$archive" > "$work/capacity.log" 2>&1; then
    echo "The installer accepted a graph without space for $step." >&2
    exit 1
  fi
  cat "$work/capacity.log"
  grep -F "bytes for $step." "$work/capacity.log" >/dev/null
  test ! -e "$root/current"
  test -z "$(sudo find "$root/releases" -mindepth 1 -print -quit)"
  test -z "$(sudo find "$root" -maxdepth 1 -type d -name '.install.*' -print -quit)"
}
expect_capacity_failure 'the compressed archive'

sudo rm "$root/filler"
archive_bytes=$(stat -c %s -- "$archive")
sudo mount -o "remount,size=$((archive_bytes + 3 * block))" "$root"
expect_capacity_failure 'the extracted graph'
sudo umount "$root"

sudo bash "$project/scripts/install-road-graph.sh" "$slot" "$work/$slot-261128.tar.zst"
first=$(readlink "$root/current")
first_container=$(docker inspect --format '{{.Id}}' "tipami-road-$slot")
test "$(docker port "tipami-road-$slot" 5000/tcp)" = "127.0.0.1:$port"
sudo bash "$project/scripts/install-road-graph.sh" "$slot" "$work/$slot-261128.tar.zst"
test "$(docker inspect --format '{{.Id}}' "tipami-road-$slot")" = "$first_container"
if sudo bash "$project/scripts/install-road-graph.sh" "$slot" "$work/$slot-261130.tar.zst"; then
  echo 'An archive with a bad checksum was accepted.' >&2
  exit 1
fi
test "$(docker inspect --format '{{.Id}}' "tipami-road-$slot")" = "$first_container"

# Fail the new generation only when systemd starts it at the stable port.
sudo mkdir -p -- "$(dirname "$rejection")"
printf '[Service]\nExecStartPre=/bin/bash -c "! /usr/bin/readlink %s/current | /usr/bin/grep -q /261129-"\n' "$root" | sudo tee "$rejection" >/dev/null
sudo systemctl daemon-reload
if sudo bash "$project/scripts/install-road-graph.sh" "$slot" "$work/$slot-261129.tar.zst"; then
  echo 'A failed activation was reported as successful.' >&2
  exit 1
fi
test "$(readlink "$root/current")" = "$first"
probe_road_graph "http://127.0.0.1:$port" "$profile" "$coordinates"

# Model an interrupted activation after the pointer switched, before it was verified.
candidate=$(sudo find "$root/releases" -mindepth 1 -maxdepth 1 -name '261129-*')
sudo ln -sfn "$candidate" "$root/current"
sudo bash "$project/scripts/install-road-graph.sh" "$slot" "$work/$slot-261128.tar.zst"
test "$(readlink "$root/current")" = "$first"

sudo rm -- "$rejection"
sudo systemctl daemon-reload
sudo bash "$project/scripts/install-road-graph.sh" "$slot" "$work/$slot-261129.tar.zst"
test "$(readlink "$root/current")" != "$first"
probe_road_graph "http://127.0.0.1:$port" "$profile" "$coordinates"

before_restart=$(docker inspect --format '{{.Id}}' "tipami-road-$slot")
sudo systemctl restart docker.service
probe_road_graph "http://127.0.0.1:$port" "$profile" "$coordinates"
systemctl is-active "$unit" >/dev/null
test "$(docker inspect --format '{{.Id}}' "tipami-road-$slot")" != "$before_restart"

printf 'Verified private graph install, checksum rejection, reapply, rollback, interrupted activation recovery, refresh, and Docker restart.\n'
