#!/usr/bin/env bash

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
  local image=$1 graph_dir=$2 host_port=${3:-}
  # OSRM requires a limit greater than two. Requests from Tipami use two points.
  # WARNING suppresses OSRM's INFO access logs, which contain coordinates.
  docker run -d --user "$(id -u):$(id -g)" --log-driver local --log-opt max-size=1m --log-opt max-file=1 \
    --publish "127.0.0.1:$host_port:5000" --volume "$graph_dir:/data:ro" "$image" \
    osrm-routed --algorithm mld --mmap --threads 2 --verbosity WARNING --max-viaroute-size 3 /data/graph.osrm
}
