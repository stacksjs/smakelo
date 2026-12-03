#!/usr/bin/env bash

download_road_graph_source() {
  local source_url=$1 destination=$2 attempt result
  for attempt in 1 2 3 4; do
    if curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
      --connect-timeout 20 --max-time 600 --continue-at - --output "$destination" "$source_url"; then
      return 0
    else
      result=$?
    fi
    case "$result" in
      5|6|7|18|22|28|52|55|56) ;; # HTTP and transient transport failures
      *) return "$result" ;;
    esac
    if (( attempt < 4 )); then
      sleep "$attempt"
    fi
  done
  return "$result"
}

require_private_docker_ports() {
  local version
  version=$(docker version --format '{{.Server.Version}}') || return
  if [[ ! "$version" =~ ^([0-9]+)\. ]] || (( 10#${BASH_REMATCH[1]} < 28 )); then
    echo "Docker Engine 28 or newer is required for private routing ports. Found $version." >&2
    return 1
  fi
}

# Stage only the files recognized by this version of osrm-routed.
stage_road_graph() {
  local image=$1 source_dir=$2 destination=$3 inputs requirement suffix
  inputs=$(docker run --rm --network none "$image" osrm-routed --list-inputs) || return
  mkdir -- "$destination" || return

  while read -r requirement suffix; do
    if [[ "$requirement" != required && "$requirement" != optional ]] \
      || [[ ! "$suffix" =~ ^\.osrm\.[a-zA-Z_][a-zA-Z0-9_.]*$ ]]; then
      echo "Unexpected OSRM runtime input: $requirement $suffix" >&2
      return 1
    fi
    if [[ "$requirement" == required || -f "$source_dir/graph$suffix" ]]; then
      ln -- "$source_dir/graph$suffix" "$destination/graph$suffix" || return
    fi
  done <<< "$inputs"
}

start_road_graph() {
  run_road_graph "$1" "$2" '' "$(id -u):$(id -g)" -d
}

run_road_graph() {
  local image=$1 graph_dir=$2 port=$3 run_as=$4
  shift 4
  # OSRM requires a limit greater than two. Requests from Tipami use two points.
  # WARNING suppresses OSRM's INFO access logs, which contain coordinates.
  docker run "$@" --user "$run_as" --log-driver local --log-opt max-size=1m --log-opt max-file=2 \
    --publish "127.0.0.1:$port:5000" --mount "type=bind,source=$graph_dir,target=/data,readonly" "$image" \
    osrm-routed --algorithm mld --mmap --threads 2 --verbosity WARNING --max-viaroute-size 3 /data/graph.osrm
}

road_graph_slot() {
  case "$1" in
    los-angeles-car) printf '%s\n' '15080 car -118.4900,34.0170;-118.4880,34.0190' ;;
    los-angeles-bike) printf '%s\n' '15081 bike -118.4900,34.0170;-118.4880,34.0190' ;;
    nordrhein-westfalen-car) printf '%s\n' '15082 car 7.1502,51.2578;7.1573,51.2645' ;;
    nordrhein-westfalen-bike) printf '%s\n' '15083 bike 7.1502,51.2578;7.1573,51.2645' ;;
    *) echo "Unknown road graph: $1" >&2; return 2 ;;
  esac
}

probe_road_graph() {
  local deadline=$((SECONDS + 30))
  local route="$1/route/v1/$2/$3?overview=simplified&geometries=geojson&steps=false&generate_hints=false&skip_waypoints=true&radiuses=150;150"
  while (( SECONDS < deadline )); do
    if curl --noproxy '*' --fail --silent --max-time 3 "$route" | jq -e '
      .code == "Ok" and (.routes[0] | .distance > 0
      and .geometry.type == "LineString" and (.geometry.coordinates | length) >= 2)
    ' >/dev/null; then
      return 0
    fi
    sleep 1
  done
  return 1
}
