#!/usr/bin/env bash

set -euo pipefail

: "${RANCHER_VERSION:=v2.16.0}"
: "${CLUSTER_NAME:=local-rancher}"
: "${K3S_IMAGE:=rancher/k3s:v1.33.8-k3s1}"
: "${HTTP_PORT:=80}"
: "${HTTPS_PORT:=443}"
: "${CLEAN:=false}"
: "${CI:=false}"

# --- Helper functions ---
info() {
  echo "[INFO] $*"
}

fatal() {
  echo "[ERROR] $*" >&2
  exit 1
}

# --- Parse arguments ---
ACTION="deploy"

while [[ $# -gt 0 ]]; do
  case "$1" in
    cleanup | --cleanup)
      ACTION="cleanup"
      shift
      ;;
    --clean)
      CLEAN=true
      shift
      ;;
    --http-port | --http_port)
      HTTP_PORT="$2"
      shift 2
      ;;
    --http-port=* | --http_port=*)
      HTTP_PORT="${1#*=}"
      shift
      ;;
    --https-port | --https_port)
      HTTPS_PORT="$2"
      shift 2
      ;;
    --https-port=* | --https_port=*)
      HTTPS_PORT="${1#*=}"
      shift
      ;;
    --cluster-name | --cluster_name)
      CLUSTER_NAME="$2"
      shift 2
      ;;
    --cluster-name=* | --cluster_name=*)
      CLUSTER_NAME="${1#*=}"
      shift
      ;;
    --version)
      RANCHER_VERSION="$2"
      shift 2
      ;;
    --version=*)
      RANCHER_VERSION="${1#*=}"
      shift
      ;;
    -h | --help)
      cat <<EOF
Usage: local_rancher.sh [options] [deploy|cleanup]

Deploys or tears down a local single-node Rancher environment on k3d.

Options:
  --clean                       Run full docker system/volume prune (default in CI)
  --http-port, --http_port      Host HTTP port for k3d load balancer (default: 80, env: HTTP_PORT)
  --https-port, --https_port    Host HTTPS port for k3d load balancer (default: 443, env: HTTPS_PORT)
  --cluster-name, --cluster_name Name of the k3d cluster (default: local-rancher, env: CLUSTER_NAME)
  --version                     Rancher Helm chart version (default: v2.16.0, env: RANCHER_VERSION)
  -h, --help                    Show this help message
EOF
      exit 0
      ;;
    deploy)
      ACTION="deploy"
      shift
      ;;
    *)
      fatal "Unknown argument: $1"
      ;;
  esac
done

cleanup() {
  info "Cleaning up resources for cluster: $CLUSTER_NAME..."
  rm -f traefik-values.yaml cert.pem key.pem || true

  info "Deleting k3d cluster $CLUSTER_NAME..."
  k3d cluster delete "$CLUSTER_NAME" 2>/dev/null || true

  if [ "$CLEAN" = "true" ] || [ "$CI" = "true" ]; then
    info "Stopping Docker containers for cluster: $CLUSTER_NAME..."
    DOCKERPS=$(docker ps -q --filter "name=k3d-${CLUSTER_NAME}" 2>/dev/null || true)
    if [ -n "$DOCKERPS" ]; then
      echo "$DOCKERPS" | xargs -r docker container stop 2>/dev/null || true
    fi

    if [ "$CI" = "true" ]; then
      info "Pruning Docker containers and volumes (CI runner)..."
      docker system prune -af 2>/dev/null || true
      docker volume prune -af 2>/dev/null || true
    else
      info "Removing Docker volumes for cluster $CLUSTER_NAME..."
      DOCKERVOLS=$(docker volume ls -q --filter "name=k3d-${CLUSTER_NAME}" 2>/dev/null || true)
      if [ -n "$DOCKERVOLS" ]; then
        echo "$DOCKERVOLS" | xargs -r docker volume rm -f 2>/dev/null || true
      fi
    fi
  fi

  if [ "$CI" != "true" ] && command -v colima &>/dev/null; then
    if [ "$CLEAN" = "true" ]; then
      info "Stopping and deleting Colima..."
      colima stop 2>/dev/null || true
      colima delete -f 2>/dev/null || true
    fi
  fi
}

if [ "$ACTION" = "cleanup" ]; then
  cleanup
  info "Cleanup complete."
  exit 0
fi

# --- Prerequisite checks ---
for cmd in k3d kubectl helm openssl docker curl; do
  if ! command -v "$cmd" &>/dev/null; then
    fatal "$cmd is not installed. Please ensure it is in PATH."
  fi
done

if [ "$CI" != "true" ] && [[ "$OSTYPE" == "darwin"* ]]; then
  if ! docker info &>/dev/null; then
    if command -v colima &>/dev/null; then
      info "Docker daemon is not running. Starting Colima with 4 CPUs and 4GB RAM..."
      colima start --cpu 4 --memory 4
      colima status
    else
      fatal "Docker daemon is not running and colima is not installed. Please start Docker."
    fi
  fi
fi

info "Cleaning up any previous environments..."
cleanup

# --- Main setup ---
info "Starting local Rancher setup..."
info "Rancher version: $RANCHER_VERSION"
info "Cluster name:    $CLUSTER_NAME"
info "HTTP port:       $HTTP_PORT"
info "HTTPS port:      $HTTPS_PORT"

info "Creating new k3d cluster..."
k3d cluster create "$CLUSTER_NAME" \
  --api-port 6443 \
  -p "${HTTP_PORT}:80@loadbalancer" \
  -p "${HTTPS_PORT}:443@loadbalancer" \
  --image "$K3S_IMAGE" \
  --k3s-arg "--disable=traefik@server:0" \
  --wait

info "Installing custom Traefik..."
helm repo add traefik https://traefik.github.io/charts
helm repo update traefik

info "Creating Traefik values file..."
cat <<EOF >traefik-values.yaml
additionalArguments:
  - "--entrypoints.web.forwardedHeaders.insecure=true"
  - "--entrypoints.websecure.forwardedHeaders.insecure=true"
EOF

helm install traefik traefik/traefik \
  --namespace kube-system \
  --values traefik-values.yaml \
  --wait

kubectl cluster-info

info "Getting k3d load balancer IP address..."
RETRY_COUNT=0
MAX_RETRIES=10
RETRY_INTERVAL=3
LOAD_BALANCER_IP=""
while [ "$RETRY_COUNT" -lt "$MAX_RETRIES" ]; do
  LOAD_BALANCER_IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "k3d-${CLUSTER_NAME}-serverlb" 2>/dev/null || true)
  if [ -n "$LOAD_BALANCER_IP" ]; then
    break
  fi
  info "Waiting for k3d load balancer to get an IP... ($((RETRY_COUNT + 1))/$MAX_RETRIES)"
  sleep "$RETRY_INTERVAL"
  RETRY_COUNT=$((RETRY_COUNT + 1))
done

if [ -z "$LOAD_BALANCER_IP" ]; then
  fatal "Could not determine k3d load balancer IP address after $((MAX_RETRIES * RETRY_INTERVAL)) seconds."
fi
info "k3d load balancer IP address is: $LOAD_BALANCER_IP"

HOSTNAME="127.0.0.1.nip.io"
info "Hostname: $HOSTNAME"

info "Adding Rancher helm repository..."
helm repo add rancher-latest https://releases.rancher.com/server-charts/latest
helm repo update rancher-latest

info "Pre-flight checks and configuration..."
info "Generating self-signed certificate..."
openssl req -x509 -newkey rsa:4096 -keyout key.pem -out cert.pem -sha256 -days 365 -nodes \
  -subj "/CN=${HOSTNAME}" \
  -addext "subjectAltName = DNS:${HOSTNAME}"

info "Creating TLS secret..."
kubectl create namespace cattle-system 2>/dev/null || true
kubectl -n cattle-system create secret tls tls-rancher-ingress \
  --cert=cert.pem \
  --key=key.pem \
  --dry-run=client -o yaml | kubectl apply -f -

info "Deploying Rancher..."
helm install rancher rancher-latest/rancher \
  --namespace cattle-system \
  --create-namespace \
  --set hostname="$HOSTNAME" \
  --set bootstrapPassword=admin \
  --set replicas=1 \
  --set image.tag="$RANCHER_VERSION" \
  --set rancherImageTag="$RANCHER_VERSION" \
  --set telemetry.enabled=false \
  --set ingress.tls.source=secret \
  --set ingress.tls.secretName=tls-rancher-ingress \
  --set ingress.ingressClassName=traefik \
  --wait \
  --timeout 15m \
  --debug

rm -f cert.pem key.pem traefik-values.yaml

API_URL="https://${HOSTNAME}"
if [ "$HTTPS_PORT" != "443" ]; then
  API_URL="https://${HOSTNAME}:${HTTPS_PORT}"
fi

# helm --wait only waits for the Rancher deployment. Rancher installs the
# webhook and registers the machine config schemas after it starts, so wait for
# those too, or the first requests can fail with "no endpoints available for
# service rancher-webhook" or "Unknown schema type".
wait_for_rancher_webhook() {
  info "Waiting for the rancher-webhook deployment..."
  for _ in $(seq 1 60); do
    if kubectl -n cattle-system get deployment rancher-webhook &>/dev/null; then
      kubectl -n cattle-system rollout status deployment/rancher-webhook --timeout=5m
      return
    fi
    sleep 5
  done

  fatal "The rancher-webhook deployment was not created after 300 seconds."
}

wait_for_machine_config_schema() {
  local schema="rke-machine-config.cattle.io.harvesterconfig"
  info "Waiting for the $schema schema..."

  local token status
  for _ in $(seq 1 60); do
    token=$(curl -sk "${API_URL}/v3-public/localProviders/local?action=login" \
      -H 'Content-Type: application/json' \
      -d '{"username":"admin","password":"admin"}' |
      sed -n 's/.*"token":"\([^"]*\)".*/\1/p' || true)
    if [ -n "$token" ]; then
      status=$(curl -sk -o /dev/null -w '%{http_code}' \
        -H "Authorization: Bearer ${token}" \
        "${API_URL}/k8s/clusters/local/v1/schemas/${schema}" || true)
      if [ "$status" = "200" ]; then
        return
      fi
    fi
    sleep 5
  done

  fatal "The $schema schema was not available after 300 seconds."
}

wait_for_rancher_webhook
wait_for_machine_config_schema

info "Rancher is deployed!"
info "Access URL:          $API_URL"
info "Bootstrap password:  admin"
