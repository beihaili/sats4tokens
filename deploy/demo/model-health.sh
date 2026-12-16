#!/bin/sh
# Cron wrapper for model-health.py (e.g. 20 */6 * * *).
# Optionally set NOTIFY_CMD to forward HIDE/RESTORE/ERROR/WARN lines to an external notifier on stdin.
set -eu
STACK_DIR="${EU_STACK_DIR:-$(cd "$(dirname "$0")" && pwd)}"
cd "$STACK_DIR" || exit 1
mkdir -p logs
touch logs/model-health.log
before=$(wc -l < logs/model-health.log)
python3 model-health.py >> logs/model-health.log 2>&1 || true
new=$(tail -n +$((before + 1)) logs/model-health.log)
alert=$(printf '%s\n' "$new" | grep -E "HIDE|RESTORE|ERROR|WARN AUTO_DISABLED" || true)
if [ -n "$alert" ] && [ -n "${NOTIFY_CMD:-}" ]; then
  printf '%s\n' "$alert" | sh -c "$NOTIFY_CMD" || true
fi
tail -n 5000 logs/model-health.log > logs/model-health.log.tmp && mv logs/model-health.log.tmp logs/model-health.log
