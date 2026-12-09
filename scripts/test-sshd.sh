#!/usr/bin/env bash
# Start a throwaway OpenSSH server for integration tests and print the env var to use.
set -euo pipefail
NAME=termindo-test-sshd
PORT=${PORT:-2222}
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" -p "$PORT:2222" \
  -e PUID=1000 -e PGID=1000 -e USER_NAME=tester -e USER_PASSWORD=termindo-test \
  -e PASSWORD_ACCESS=true \
  lscr.io/linuxserver/openssh-server:latest >/dev/null
wait_ready() {
  for _ in $(seq 1 30); do
    if docker logs --since "$1" "$NAME" 2>&1 | grep -q "Server listening\|sshd is listening\|done"; then break; fi
    sleep 1
  done
  sleep 2
}
wait_ready 0
# The image disables forwarding; the port-forward tests need it.
docker exec "$NAME" sed -i \
  's/^AllowTcpForwarding no/AllowTcpForwarding yes/; s/^GatewayPorts no/GatewayPorts clientspecified/' \
  /config/sshd/sshd_config
since=$(date +%s)
docker restart "$NAME" >/dev/null
wait_ready "$since"
echo "export TERMINDO_TEST_SSH=127.0.0.1:$PORT:tester:termindo-test"
echo "# stop with: docker rm -f $NAME"
