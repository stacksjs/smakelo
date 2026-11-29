#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 4 ]]; then
  echo 'Usage: bash scripts/build-road-graph.sh <market> <car|bike> <YYMMDD> <output-directory>' >&2
  exit 2
fi

market=$1
profile=$2
snapshot=$3
output=$4

case "$market" in
  los-angeles)
    source_area=north-america/us/california/socal
    checks=(
      'Santa Monica|-118.4900,34.0170;-118.4880,34.0190'
      'Moorpark|-118.88284,34.28555;-118.87920,34.28485'
      'Ojai|-119.2453,34.4476;-119.2422,34.4476'
      'Tehachapi|-118.4493,35.1327;-118.4454,35.1327'
    )
    ;;
  nordrhein-westfalen)
    source_area=europe/germany/nordrhein-westfalen
    checks=(
      'Wuppertal|7.1502,51.2578;7.1573,51.2645'
      'Gescher|7.0053,51.9556;7.0102,51.9576'
    )
    ;;
  *)
    echo "Unknown routing market: $market" >&2
    exit 2
    ;;
esac

case "$profile" in
  car) lua_profile=car ;;
  bike) lua_profile=bicycle ;;
  *)
    echo "Unknown routing profile: $profile" >&2
    exit 2
    ;;
esac

if [[ ! "$snapshot" =~ ^[0-9]{6}$ ]]; then
  echo 'Use the six-digit date of a published Geofabrik snapshot (YYMMDD).' >&2
  exit 2
fi

project=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
image=$(cat "$project/cloud/road-routing/osrm-image")
source_name="${source_area##*/}-$snapshot.osm.pbf"
source_url="https://download.geofabrik.de/$source_area-$snapshot.osm.pbf"
bundle_name="$market-$profile-$snapshot.tar.zst"
mkdir -p "$output"
output=$(cd "$output" && pwd -P)

if [[ -e "$output/$bundle_name" || -e "$output/$bundle_name.sha256" ]]; then
  echo "The output directory already contains a bundle for $market, $profile and $snapshot." >&2
  exit 2
fi

work=$(mktemp -d)
container=
cleanup() {
  if [[ -n "$container" ]]; then
    docker rm -f "$container" >/dev/null
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT

download=(curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https'
  --retry 3 --retry-connrefused --connect-timeout 20 --max-time 600)
"${download[@]}" "$source_url.md5" --output "$work/source.md5"
read -r published_md5 published_name < "$work/source.md5"
if [[ ! "$published_md5" =~ ^[a-f0-9]{32}$ || "$published_name" != "$source_name" ]]; then
  echo 'Geofabrik did not publish the expected checksum for this snapshot.' >&2
  exit 1
fi

"${download[@]}" "$source_url" --output "$work/graph.osm.pbf"
printf '%s  %s\n' "$published_md5" "$work/graph.osm.pbf" | md5sum --check
source_sha256=$(sha256sum "$work/graph.osm.pbf" | cut -d ' ' -f 1)

docker pull "$image"
build=(docker run --rm --network none --user "$(id -u):$(id -g)" -v "$work:/data" "$image")
"${build[@]}" osrm-extract --threads 4 -p "/opt/$lua_profile.lua" /data/graph.osm.pbf
"${build[@]}" osrm-partition --threads 4 /data/graph.osrm
"${build[@]}" osrm-customize --threads 4 /data/graph.osrm

# Ship the runtime's inputs and keep preprocessing files out of the archive.
mkdir "$work/bundle"
"${build[@]}" osrm-routed --list-inputs > "$work/runtime-inputs"
while read -r requirement suffix; do
  if [[ ! "$suffix" =~ ^\.osrm\.[a-zA-Z_][a-zA-Z0-9_.]*$ ]]; then
    echo "Unexpected OSRM runtime input: $suffix" >&2
    exit 1
  fi
  if [[ "$requirement" == required || -f "$work/graph$suffix" ]]; then
    ln "$work/graph$suffix" "$work/bundle/graph$suffix"
  fi
done < "$work/runtime-inputs"

# Verify the exact files being packaged through a private, memory-mapped server.
container=$(docker run -d --user "$(id -u):$(id -g)" --log-driver none \
  -p 127.0.0.1::5000 -v "$work/bundle:/data:ro" "$image" \
  osrm-routed --algorithm mld --mmap --threads 2 --verbosity WARNING --max-viaroute-size 2 /data/graph.osrm)
origin="http://$(docker port "$container" 5000/tcp)"
for check in "${checks[@]}"; do
  place=${check%%|*}
  coordinates=${check#*|}
  route="$origin/route/v1/$profile/$coordinates?overview=simplified&geometries=geojson&steps=false&generate_hints=false&skip_waypoints=true&radiuses=150;150"
  : > "$work/route.json"
  if ! latency=$(curl --fail-with-body --silent --show-error --retry 10 --retry-connrefused --retry-delay 1 --max-time 5 \
    --write-out '%{time_total}' --output "$work/route.json" "$route") \
    || ! distance=$(jq -er 'select(.code == "Ok").routes[0]
      | select(.distance > 0 and .geometry.type == "LineString" and (.geometry.coordinates | length) >= 2)
      | .distance' "$work/route.json"); then
    echo "The $profile graph failed its route check in $place." >&2
    if [[ -s "$work/route.json" ]]; then
      jq -c '{code, message}' "$work/route.json" >&2
    fi
    exit 1
  fi
  printf '%s (%s): %s m in %s s\n' "$place" "$profile" "$distance" "$latency"
done

runtime_memory=$(docker stats --no-stream --format '{{.MemUsage}}' "$container")
graph_bytes=$(du -sb "$work/bundle" | cut -f 1)
jq -n --arg market "$market" --arg profile "$profile" --arg snapshot "$snapshot" \
  --arg image "$image" --arg source "$source_url" --arg md5 "$published_md5" --arg sha256 "$source_sha256" \
  --argjson graphBytes "$graph_bytes" --arg runtimeMemory "$runtime_memory" \
  '{market: $market, profile: $profile, snapshot: $snapshot, image: $image, algorithm: "mld",
    source: {url: $source, md5: $md5, sha256: $sha256}, graphBytes: $graphBytes, runtimeMemory: $runtimeMemory}' \
  | tee "$work/bundle/manifest.json"
cp "$project/cloud/road-routing/NOTICE" "$work/bundle/NOTICE"

tar -I 'zstd -3 -T2' -C "$work/bundle" -cf "$work/$bundle_name" .
(cd "$work" && sha256sum "$bundle_name" > "$bundle_name.sha256")
mv "$work/$bundle_name" "$work/$bundle_name.sha256" "$output/"
