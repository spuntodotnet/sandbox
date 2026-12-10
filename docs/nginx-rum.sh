#!/bin/sh
# The RUM's configuration for nginx (docs/nginx.conf), from what the Spunto Cloud console sets in the service:
# SPUNTO_RUM_SITE (the gate, otel.cloud.spunto.net), SPUNTO_RUM_CLIENT_TOKEN (a public `scr_…` token),
# SPUNTO_RUM_APPLICATION_ID (`spunto-sandbox/site`). Run by the nginx image's entrypoint at each start
# (/docker-entrypoint.d/40-rum.sh), and once in the build, which leaves it empty: no RUM.
# Written as nginx variables, not by envsubst: without the variables, the file must say « nothing » rather than fail.
set -eu
out=${1:-/etc/nginx/rum.conf}
site=${SPUNTO_RUM_SITE:-} token=${SPUNTO_RUM_CLIENT_TOKEN:-} app=${SPUNTO_RUM_APPLICATION_ID:-}
# into a quoted nginx string and a JSON one: none of them needs a quote, a backslash or a space
safe() { case "$1" in "" | *[!A-Za-z0-9._/:-]*) return 1 ;; esac; }
if safe "$site" && safe "$token" && safe "$app"; then
  printf "set \$rum_site '%s';\nset \$rum_config '{\"clientToken\":\"%s\",\"applicationId\":\"%s\"}';\n" "$site" "$token" "$app" > "$out"
  echo "$0: RUM to $site, application $app"
else
  printf "set \$rum_site '';\nset \$rum_config '';\n" > "$out"
  echo "$0: no RUM (SPUNTO_RUM_* unset, or not what they should be)"
fi
