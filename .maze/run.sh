#!/usr/bin/env bash
set -euo pipefail
compose() { docker compose -p petclinic-energy -f .maze/compose.yml "$@"; }
k6() {
  docker run --rm --network host -v "$PWD/.maze:/maze:ro" -e MODE="$1" -e FOCUS=mixed -e RATE=2 \
    -e DURATION_SECONDS="$2" grafana/k6:0.55.0 run /maze/workload.js
}
case $1 in
  build)
    # Both sides use the same code, so the images are built once.
    [[ $SIDE == baseline ]] || exit 0
    ./mvnw -B -q -DskipTests -P buildDocker install -am -pl spring-petclinic-config-server,spring-petclinic-discovery-server,spring-petclinic-customers-service,spring-petclinic-visits-service,spring-petclinic-vets-service,spring-petclinic-api-gateway
    ;;
  up)
    compose up -d
    for _ in $(seq 1 120); do
      if curl -fsS http://127.0.0.1:8080/api/vet/vets > /dev/null 2>&1 &&
        curl -fsS http://127.0.0.1:8080/api/gateway/owners/6 > /dev/null 2>&1 &&
        curl -fsS "http://127.0.0.1:8080/api/visit/pets/visits?petId=7" > /dev/null 2>&1; then
        exit 0
      fi
      sleep 2
    done
    compose logs --tail 30
    exit 1
    ;;
  warm) k6 warm 60 ;;
  load) k6 load 120 ;;
  down) compose down -v --remove-orphans ;;
esac
