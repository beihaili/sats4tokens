#!/bin/sh
# Copy the relay's channels into the demo DB, so the demo serves exactly the same models.
#
# Production is only READ: one mysqldump --single-transaction (consistent snapshot, no locks) of
#   channels, abilities            — the routing table (upstream base_url + keys)
#   options (pricing keys only)    — model/group ratios, so the demo bills like production
# Users, tokens, logs, top-ups and every other option stay behind.
# Then the demo-only options are written: EPay → cashu-epay gateway, public URLs, money in EUR, logo,
# registration (open only behind Turnstile), site name and notice, token groups, chat apps, API addresses;
# and english-logs.sql (trigger: new-api's hard-coded Chinese log lines → English).
#
# Re-runnable: replaces the demo's channels/abilities each time. Restarts only cashu-demo-newapi.
set -eu
cd "$(dirname "$0")"
load_dotenv() {
  env_file="$1"
  [ -f "$env_file" ] || { echo "ERROR: missing $env_file" >&2; exit 1; }
  while IFS= read -r raw_line || [ -n "$raw_line" ]; do
    line="${raw_line%$(printf '\r')}"
    case "$line" in
      ''|'#'*) continue ;;
      export\ *) line="${line#export }" ;;
    esac
    case "$line" in
      *=*)
        key="${line%%=*}"
        val="${line#*=}"
        ;;
      *) continue ;;
    esac
    key="$(printf '%s' "$key" | tr -d ' \t')"
    case "$key" in
      ''|[!A-Za-z_]*|*[!A-Za-z0-9_]*) continue ;;
    esac
    case "$val" in
      \"*\") val="${val#\"}"; val="${val%\"}" ;;
      \'*\') val="${val#\'}"; val="${val%\'}" ;;
    esac
    export "$key=$val"
  done < "$env_file"
}
load_dotenv ./.env
PROD="${UPSTREAM_MYSQL_CONTAINER:-upstream-relay-mysql}"
DEMO=cashu-demo-mysql
CONSOLE_URL=${CONSOLE_URL:?set CONSOLE_URL in .env: new-api console public URL, e.g. https://console.example.com}
SHOP_URL=${SHOP_URL:?set SHOP_URL in .env: gateway public URL, e.g. https://shop.example.com}

# Unit pricing: new-api stores model prices in internal quota units (1 unit = 500000 quota). The EU relay
# sells and displays EUR at 7.5 units per €1 (UNIT_PRICE = €0.1333… per unit): new-api Price = display rate.
UNIT_PRICE=0.133333333333
[ "${FIAT:-}" = eur ] || { echo "set FIAT=eur in .env: the gateway charges new-api's Price in it" >&2; exit 1; }

PRICING_KEYS="'ModelRatio','CompletionRatio','CacheRatio','CreateCacheRatio','ModelPrice','GroupRatio',
'UserUsableGroups','AutoGroups','DefaultUseAutoGroup','group_ratio_setting.group_special_usable_group',
'billing_setting.billing_expr','billing_setting.billing_mode','channel_affinity_setting.rules',
'AudioRatio','AudioCompletionRatio','ImageRatio','QuotaPerUnit',
'AutomaticRetryStatusCodes','AutomaticDisableStatusCodes',
'AutomaticDisableChannelEnabled','AutomaticEnableChannelEnabled','ChannelDisableThreshold','RetryTimes',
'ModelRequestRateLimitEnabled','ModelRequestRateLimitCount','ModelRequestRateLimitDurationMinutes',
'ModelRequestRateLimitSuccessCount','ModelRequestRateLimitGroup','theme.frontend','Logo'"

umask 077
mkdir -p seed
trap 'rm -f seed/channels.sql seed/options.sql seed/demo-options.sql' EXIT INT TERM
DUMP='MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysqldump -uroot --single-transaction --no-tablespaces --set-gtid-purged=OFF --skip-triggers --no-create-info --complete-insert'
docker exec "$PROD" sh -c "$DUMP newapi channels abilities" > seed/channels.sql 2>/dev/null
docker exec "$PROD" sh -c "$DUMP --replace --where=\"\\\`key\\\` in ($(echo $PRICING_KEYS))\" newapi options" > seed/options.sql 2>/dev/null

# demo-only settings (values are ours, not production's)
q() { printf "REPLACE INTO options (\`key\`, value) VALUES ('%s', '%s');\n" "$1" "$2"; }
{
  q ServerAddress "$CONSOLE_URL" # return links after a top-up
  q PayAddress "$SHOP_URL"       # top-up checkout: the gateway's /submit.php
  q CustomCallbackAddress "http://new-api:3000" # the gateway reaches new-api on the private network
  q EpayId 1001
  q EpayKey "$EPAY_KEY"
  q PayMethods '[{"name":"Lightning Network","type":"lightning","color":"#f7931a"},{"name":"USDC · Base / Solana","type":"usdc","color":"#2775ca"}]'
  q Price "$UNIT_PRICE" # € per unit; new-api charges units × Price, the gateway takes it in FIAT=eur
  q general_setting.quota_display_type CUSTOM
  q general_setting.custom_currency_symbol "€"
  q general_setting.custom_currency_exchange_rate "$UNIT_PRICE" # shown = units × rate
  # the wallet labels presets "units × USDExchangeRate" and Model Square's "Recharge" prices divide by it:
  # = Price, so presets read 2…100 (€) and Recharge = Standard (upstream new-api only uses USDExchangeRate for non-custom displays).
  q USDExchangeRate "$UNIT_PRICE"
  # top-ups are whole units: presets and minimum in units (15 = €2, … 750 = €100)
  q payment_setting.amount_options "[15,30,75,150,375,750]"
  q MinTopUp 15
  # production's Logo is a path on its own site (404 here); LOGO_URL = an absolute URL of the same image
  [ -z "${LOGO_URL:-}" ] || q Logo "$LOGO_URL"
  q payment_setting.compliance_confirmed true
  q payment_setting.compliance_terms_version v1
  q payment_setting.compliance_confirmed_at "$(date +%s)"
  q payment_setting.compliance_confirmed_by 1
  # sign-up is open only with Cloudflare Turnstile (new-api checks it on register/login/verification/reset);
  # without both keys in .env registration stays closed. The secret only lives in .env and the DB.
  if [ -n "${TURNSTILE_SITE_KEY:-}" ] && [ -n "${TURNSTILE_SECRET_KEY:-}" ]; then
    q TurnstileSiteKey "$TURNSTILE_SITE_KEY"
    q TurnstileSecretKey "$TURNSTILE_SECRET_KEY"
    q TurnstileCheckEnabled true
    q RegisterEnabled true
    q PasswordRegisterEnabled true
  else
    q TurnstileCheckEnabled false
    q RegisterEnabled false
    q PasswordRegisterEnabled false
  fi
  # EU relay branding: no "demo" wording in anything users see
  q SystemName "Sats4Tokens · Europe"
  # Escape backslashes BEFORE single quotes so default MySQL escaping cannot break out of the literal.
  if [ -s secrets/eu-notice.md ]; then
    q Notice "$(sed -e 's/\\/\\\\/g' -e "s/'/''/g" secrets/eu-notice.md)"
  fi
  # API key groups: every user here is in "default". Production's extra group offers (e.g. a video-model trial
  # group for default users) don't apply to this relay, so a new key only offers "default", described in English.
  q UserUsableGroups '{"default":"All-in-one: GPT + Claude + images + early access"}'
  q group_ratio_setting.group_special_usable_group '{}'
  # "Chat" links in the API key menu: new-api's defaults, with English names (\\" = a quote inside a JSON string)
  q Chats '[{"Cherry Studio":"cherrystudio://providers/api-keys?v=1&data={cherryConfig}"},{"AionUI":"aionui://provider/add?v=1&data={aionuiConfig}"},{"FluentRead":"fluentread"},{"CC Switch":"ccswitch"},{"DeepChat":"deepchat://provider/install?v=1&data={deepchatConfig}"},{"Lobe Chat":"https://chat-preview.lobehub.com/?settings={\\"keyVaults\\":{\\"openai\\":{\\"apiKey\\":\\"{key}\\",\\"baseURL\\":\\"{address}/v1\\"}}}"},{"AI as Workspace":"https://aiaw.app/set-provider?provider={\\"type\\":\\"openai\\",\\"settings\\":{\\"apiKey\\":\\"{key}\\",\\"baseURL\\":\\"{address}/v1\\",\\"compatibility\\":\\"strict\\"}}"},{"AMA":"ama://set-api-key?server={address}&key={key}"},{"OpenCat":"opencat://team/join?domain={address}&token={key}"}]'
  # Dashboard "API Info" panel: which base URL to use (the API Keys page's Base URL button is patch-console.py)
  q console_setting.api_info_enabled true
  q console_setting.api_info "[{\"id\":1,\"route\":\"OpenAI-compatible\",\"url\":\"$CONSOLE_URL/v1\",\"description\":\"Base URL for OpenAI SDKs and most apps\",\"color\":\"blue\"},{\"id\":2,\"route\":\"Claude Code / Anthropic\",\"url\":\"$CONSOLE_URL\",\"description\":\"ANTHROPIC_BASE_URL, without /v1\",\"color\":\"orange\"}]"
} > seed/demo-options.sql

# Optional site-local SQL overlay (set LOCAL_OVERLAY_SQL=secrets/eu-ds41.sql in .env to fail closed on this host)
OVERLAY_SQL="${LOCAL_OVERLAY_SQL:-}"
[ -z "$OVERLAY_SQL" ] || test -s "$OVERLAY_SQL"

# Optional exclusions for the EU-local internal-status-probe group (set in server .env to keep upstream names out of the public repo)
PROBE_EXCL_CH="0"
PROBE_EXCL_C="0"
if [ -n "${PROBE_EXCLUDE_CHANNEL_IDS:-}" ]; then
  case ",${PROBE_EXCLUDE_CHANNEL_IDS}," in
    *,,*|*[!0-9,]*)
      echo "ERROR: invalid PROBE_EXCLUDE_CHANNEL_IDS (expected comma-separated integers)" >&2
      exit 1
      ;;
  esac
  PROBE_EXCL_CH="${PROBE_EXCL_CH} OR id IN (${PROBE_EXCLUDE_CHANNEL_IDS})"
  PROBE_EXCL_C="${PROBE_EXCL_C} OR c.id IN (${PROBE_EXCLUDE_CHANNEL_IDS})"
fi
if [ -n "${PROBE_EXCLUDE_CLAUDE_NAME_SUBSTR:-}" ]; then
  case "$PROBE_EXCLUDE_CLAUDE_NAME_SUBSTR" in
    *[!a-zA-Z0-9.-]*)
      echo "ERROR: invalid PROBE_EXCLUDE_CLAUDE_NAME_SUBSTR (expected [a-zA-Z0-9.-])" >&2
      exit 1
      ;;
  esac
  PROBE_EXCL_SUBSTR="$(printf '%s' "$PROBE_EXCLUDE_CLAUDE_NAME_SUBSTR" | tr '[:upper:]' '[:lower:]')"
  PROBE_EXCL_CH="${PROBE_EXCL_CH} OR (LOWER(COALESCE(name, '')) LIKE '%${PROBE_EXCL_SUBSTR}%' AND LOWER(COALESCE(models, '')) LIKE '%claude%')"
  PROBE_EXCL_C="${PROBE_EXCL_C} OR (LOWER(COALESCE(c.name, '')) LIKE '%${PROBE_EXCL_SUBSTR}%' AND LOWER(COALESCE(c.models, '')) LIKE '%claude%')"
fi

docker stop cashu-demo-newapi >/dev/null
{
  echo "SET FOREIGN_KEY_CHECKS=0; TRUNCATE channels; TRUNCATE abilities;"
  cat seed/channels.sql seed/options.sql seed/demo-options.sql english-logs.sql
  echo "SET FOREIGN_KEY_CHECKS=1;"
} | docker exec -i "$DEMO" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --default-character-set=utf8mb4 -uroot newapi'
# Derive EU-local internal-status-probe group independently of production (model-health.py depends on it).
# Runs BEFORE site-local overlays (e.g. eu-ds41.sql) so overlay-only models keep their exact enable_groups contract.
# Executed separately without `|| true` so any SQL error aborts before starting cashu-demo-newapi.
docker exec -i "$DEMO" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --default-character-set=utf8mb4 -uroot newapi' <<SQL
START TRANSACTION;
UPDATE options
SET value = JSON_SET(value, '\$."internal-status-probe"', 1)
WHERE \`key\` = 'GroupRatio';

UPDATE channels
SET \`group\` = CONCAT(\`group\`, ',internal-status-probe')
WHERE status = 1
  AND FIND_IN_SET('default', REPLACE(\`group\`, ' ', '')) > 0
  AND FIND_IN_SET('internal-status-probe', REPLACE(\`group\`, ' ', '')) = 0
  AND NOT (${PROBE_EXCL_CH});

INSERT IGNORE INTO abilities (\`group\`, model, channel_id, enabled, priority, weight, tag)
SELECT 'internal-status-probe', a.model, a.channel_id, a.enabled, a.priority, a.weight, a.tag
FROM abilities a
JOIN channels c ON c.id = a.channel_id
WHERE a.\`group\` = 'default'
  AND a.enabled = 1
  AND c.status = 1
  AND FIND_IN_SET('default', REPLACE(c.\`group\`, ' ', '')) > 0
  AND FIND_IN_SET('internal-status-probe', REPLACE(c.\`group\`, ' ', '')) > 0
  AND NOT (${PROBE_EXCL_C});
COMMIT;
SQL

if [ -n "$OVERLAY_SQL" ]; then
  docker exec -i "$DEMO" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --default-character-set=utf8mb4 -uroot newapi' < "$OVERLAY_SQL"
elif [ -s secrets/eu-ds41.sql ]; then
  docker exec -i "$DEMO" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --default-character-set=utf8mb4 -uroot newapi' < secrets/eu-ds41.sql
fi

# Fail-closed gate: verify internal-status-probe exists in GroupRatio, has enabled abilities, and excludes blocked channels.
PROBE_CHECK="$(docker exec -i "$DEMO" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --default-character-set=utf8mb4 -uroot newapi -N -B' <<SQL
SELECT CONCAT(
  COALESCE((SELECT JSON_CONTAINS_PATH(value, 'one', '\$."internal-status-probe"') FROM options WHERE \`key\` = 'GroupRatio' LIMIT 1), 0),
  ':',
  (SELECT COUNT(*) FROM abilities WHERE \`group\` = 'internal-status-probe' AND enabled = 1),
  ':',
  (SELECT COUNT(*) FROM abilities a JOIN channels c ON c.id = a.channel_id WHERE a.\`group\` = 'internal-status-probe' AND a.enabled = 1 AND (${PROBE_EXCL_C}))
);
SQL
)"
PROBE_RATIO_OK="${PROBE_CHECK%%:*}"
PROBE_REST="${PROBE_CHECK#*:}"
PROBE_ABILITY_COUNT="${PROBE_REST%%:*}"
PROBE_EXCL_COUNT="${PROBE_REST#*:}"
case "$PROBE_ABILITY_COUNT" in
  ''|*[!0-9]*) PROBE_ABILITY_OK=0 ;;
  *) [ "$PROBE_ABILITY_COUNT" -gt 0 ] && PROBE_ABILITY_OK=1 || PROBE_ABILITY_OK=0 ;;
esac
if [ "$PROBE_RATIO_OK" != "1" ] || [ "$PROBE_ABILITY_OK" != "1" ] || [ "$PROBE_EXCL_COUNT" != "0" ]; then
  echo "ERROR: internal-status-probe derivation check failed (GroupRatio_has_key=${PROBE_RATIO_OK:-missing}, enabled_abilities=${PROBE_ABILITY_COUNT:-missing}, excluded_abilities=${PROBE_EXCL_COUNT:-missing}); refusing to start cashu-demo-newapi" >&2
  exit 1
fi

SOLE_AUTOBAN_IDS="$(docker exec -i "$DEMO" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --default-character-set=utf8mb4 -uroot newapi -N -B' <<'SQL'
SELECT GROUP_CONCAT(DISTINCT sole.channel_id ORDER BY sole.channel_id SEPARATOR ',')
FROM (
  SELECT a.`group`, a.model, MIN(a.channel_id) AS channel_id
  FROM abilities a
  JOIN channels c ON c.id = a.channel_id
  WHERE a.`group` IN ('default', 'internal-status-probe')
    AND a.enabled = 1
    AND c.status = 1
  GROUP BY a.`group`, a.model
  HAVING COUNT(DISTINCT a.channel_id) = 1
) sole
JOIN channels ch ON ch.id = sole.channel_id
WHERE ch.status = 1
  AND ch.auto_ban <> 0;
SQL
)"
SOLE_AUTOBAN_COUNT=0
if [ -n "$SOLE_AUTOBAN_IDS" ] && [ "$SOLE_AUTOBAN_IDS" != "NULL" ]; then
  case ",${SOLE_AUTOBAN_IDS}," in
    *,,*|*[!0-9,]*)
      echo "ERROR: unexpected sole-route channel id list; refusing to start cashu-demo-newapi" >&2
      exit 1
      ;;
  esac
  SOLE_AUTOBAN_COUNT="$(docker exec -i "$DEMO" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --default-character-set=utf8mb4 -uroot newapi -N -B' <<SQL
UPDATE channels
SET auto_ban = 0
WHERE status = 1
  AND auto_ban <> 0
  AND id IN (${SOLE_AUTOBAN_IDS});
SELECT ROW_COUNT();
SQL
)"
fi
echo "sole-route auto_ban=0 guard: ${SOLE_AUTOBAN_COUNT:-0} channel(s) updated"

docker start cashu-demo-newapi >/dev/null

docker exec "$DEMO" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot newapi -N -e "select concat(count(*), \" channels (\", sum(status=1), \" enabled)\") from channels; select concat(count(*), \" abilities\") from abilities;"' 2>/dev/null
rm -f seed/channels.sql seed/options.sql seed/demo-options.sql # upstream keys, EpayKey, Turnstile secret; the DB has them now
./export-upstreams.sh # refresh the anonymized /network snapshot
