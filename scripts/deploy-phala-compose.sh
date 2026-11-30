#!/usr/bin/env bash
# Private logs and the encrypted environment carry over in both deployment phases.
set -euo pipefail

# The pinned Phala CLI stops waiting for an update after a fixed 300 seconds,
# with no option to change it, even while the CVM is still applying the update.
# When that happens, keep watching the CVM ourselves, with the same test the
# CLI's wait uses (running, nothing in progress), for this much longer.
EXTRA_WAIT_SECONDS="${PHALA_DEPLOY_EXTRA_WAIT_SECONDS:-900}"
POLL_SECONDS="${PHALA_DEPLOY_POLL_SECONDS:-15}"
LOCK_RETRY_SECONDS="${PHALA_DEPLOY_LOCK_RETRY_SECONDS:-60}"

wait_for_cvm_ready() {
  local status_file deadline
  status_file="$(mktemp)"
  deadline=$((SECONDS + EXTRA_WAIT_SECONDS))
  echo "The update was accepted and is still being applied; watching the CVM for up to ${EXTRA_WAIT_SECONDS}s more"
  while :; do
    if ! phala api "/cvms/${PHALA_APP_ID}" -q '{status,in_progress}' >"$status_file" 2>/dev/null; then
      echo "  Could not read the CVM status"
    elif node -e '
      let cvm;
      try {
        cvm = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      } catch {
        console.log("  CVM status was not readable");
        process.exit(1);
      }
      console.log(`  status=${cvm.status}, in_progress=${cvm.in_progress}`);
      process.exit(cvm.status === "running" && !cvm.in_progress ? 0 : 1);
    ' "$status_file"; then
      rm -f "$status_file"
      echo "CVM is ready"
      return 0
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      break
    fi
    sleep "$POLL_SECONDS"
  done
  rm -f "$status_file"
  echo "CVM is still not ready after ${EXTRA_WAIT_SECONDS}s more"
  return 1
}

for attempt in {1..20}; do
  echo "Phala deploy attempt ${attempt}/20"
  set +e
  phala deploy --wait --cvm-id "${PHALA_APP_ID:?missing CVM}" -c "$1" -e /tmp/phala.env --no-public-logs 2>&1 | tee /tmp/phala-deploy.log
  status=${PIPESTATUS[0]}
  set -e

  if [ "$status" -eq 0 ]; then
    exit 0
  fi

  # Only the CLI's wait gave up: the update itself was accepted, so don't submit it again.
  if grep -q "Wait failed: Timeout waiting for CVM to be ready" /tmp/phala-deploy.log; then
    if wait_for_cvm_ready; then
      exit 0
    fi
    exit "$status"
  fi

  if grep -q "Another operation is already in progress" /tmp/phala-deploy.log; then
    if [ "$attempt" -eq 20 ]; then
      echo "Phala deploy is still locked after ${attempt} attempts"
      exit "$status"
    fi
    echo "Phala reports an operation in progress; waiting ${LOCK_RETRY_SECONDS}s before retrying"
    sleep "$LOCK_RETRY_SECONDS"
    continue
  fi

  exit "$status"
done
