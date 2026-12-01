#!/bin/sh
# Keeps website analytics for 25 months, the period the privacy policy states
# (apps/web/public/legal/privacy.html). Rybbit gives its bot and replay tables
# short TTLs of its own and leaves every other table, `events` among them,
# without one; this gives each of those a TTL on its time column, which is the
# column its monthly partition key reads.
#
# compose.yaml runs it once the backend answers /health, which Rybbit does only
# after creating its tables, so a table a new release adds is covered on the
# deploy that brings it. A table it sets carries the comment below; changing
# MONTHS changes the comment, so the next run resets those tables and no others.
set -eu

MONTHS=25
PREFIX='merkur retention:'
MARKER="$PREFIX $MONTHS months, deploy/analytics/clickhouse/retention.sh"

query() {
  clickhouse-client --host clickhouse --password "$CLICKHOUSE_PASSWORD" --query "$1"
}

# Each table to set, with the column its partition key reads (empty when the key
# is not `toYYYYMM(<column>)`).
tables=$(query "
  SELECT name, extract(partition_key, '^toYYYYMM\\\\((\\\\w+)\\\\)\$')
  FROM system.tables
  WHERE database = 'analytics'
    AND engine LIKE '%MergeTree'
    AND if(startsWith(comment, '$PREFIX'),
           comment != '$MARKER',
           position(create_table_query, ' TTL ') = 0)
  ORDER BY name
  FORMAT TSVRaw")

if [ -z "$tables" ]; then
  echo "retention: every analytics table already expires its rows"
  exit 0
fi

printf '%s\n' "$tables" | while IFS="$(printf '\t')" read -r table column; do
  if [ -z "$column" ]; then
    echo "retention: analytics.$table is not partitioned by month of one column; give it a TTL by hand" >&2
    exit 1
  fi
  query "ALTER TABLE analytics.\`$table\` MODIFY TTL toDateTime(\`$column\`) + INTERVAL $MONTHS MONTH"
  query "ALTER TABLE analytics.\`$table\` MODIFY COMMENT '$MARKER'"
  echo "retention: analytics.$table keeps $MONTHS months by $column"
done
