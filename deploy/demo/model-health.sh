#!/bin/sh
set -eu
STACK_DIR="${EU_STACK_DIR:-$(cd "$(dirname "$0")" && pwd)}"
cd "$STACK_DIR" || exit 1
mkdir -p logs
touch logs/model-health.log
before=$(wc -l < logs/model-health.log | tr -d ' ')
python3 "${MODEL_HEALTH_PY:-model-health.py}" >> logs/model-health.log 2>&1 || true
new=$(tail -n +$((before + 1)) logs/model-health.log)
alert=$(printf '%s\n' "$new" | grep -E "HIDE|RESTORE|ERROR|WARN AUTO_DISABLED" || true)
if [ -n "$alert" ]; then
  if [ -n "${NOTIFY_CMD:-}" ]; then
    printf '%s\n' "$alert" | sh -c "$NOTIFY_CMD" || true
  else
    ALERT_GATE_BIN="${ALERT_GATE:-$STACK_DIR/monitor/alert-gate.sh}"
    NOTIFY_BIN="${NOTIFY_SCRIPT:-$STACK_DIR/monitor/notify.sh}"
    if [ -x "$ALERT_GATE_BIN" ]; then
      printf '%s\n' "$alert" | \
        ALERT_BYPASS_BUDGET=1 \
        NOTIFY_SOURCE="${NOTIFY_SOURCE:-model-health.sh}" \
        ALERT_GATE_STATE="${ALERT_GATE_STATE:-$STACK_DIR/monitor/state/alert-gate.state}" \
        BARK_KEY_FILE="${BARK_KEY_FILE:-$STACK_DIR/secrets/bark-key}" \
        SENDKEY_FILE="${SENDKEY_FILE:-$STACK_DIR/secrets/serverchan-sendkey}" \
        PUSHPLUS_TOKEN_FILE="${PUSHPLUS_TOKEN_FILE:-$STACK_DIR/secrets/pushplus-token}" \
        "$ALERT_GATE_BIN" warn "${MODEL_HEALTH_DEDUP_KEY:-eu-model-health}" "EU model health" - || true
    elif [ -x "$NOTIFY_BIN" ]; then
      printf '%s\n' "$alert" | \
        NOTIFY_SOURCE="${NOTIFY_SOURCE:-model-health.sh}" \
        BARK_KEY_FILE="${BARK_KEY_FILE:-$STACK_DIR/secrets/bark-key}" \
        SENDKEY_FILE="${SENDKEY_FILE:-$STACK_DIR/secrets/serverchan-sendkey}" \
        PUSHPLUS_TOKEN_FILE="${PUSHPLUS_TOKEN_FILE:-$STACK_DIR/secrets/pushplus-token}" \
        "$NOTIFY_BIN" warn "EU model health" - || true
    fi
  fi
fi
tail -n 5000 logs/model-health.log > logs/model-health.log.tmp && mv logs/model-health.log.tmp logs/model-health.log
