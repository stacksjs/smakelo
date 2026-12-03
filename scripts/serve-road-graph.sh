#!/usr/bin/env bash
set -euo pipefail

project=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
source "$project/scripts/road-graph-runtime.sh"
slot=${1:?Specify a road graph slot}
spec=$(road_graph_slot "$slot")
read -r port _ <<< "$spec"
require_private_docker_ports
graph=$(readlink -e "/var/lib/tipami-road-routing/$slot/current")
image=$(jq -er '.image' "$graph/manifest.json")
run_road_graph "$image" "$graph" "$port" 65534:65534 --rm --pull=never --name "tipami-road-$slot"
