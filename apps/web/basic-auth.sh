#!/bin/sh
# Runs before nginx starts (nginx image executes /docker-entrypoint.d/*.sh).
# BASIC_AUTH="user:password" turns on HTTP basic auth for the whole site (UI + /api).
set -eu
CONF=/etc/nginx/auth.conf
if [ -n "${BASIC_AUTH:-}" ]; then
  user="${BASIC_AUTH%%:*}"
  pass="${BASIC_AUTH#*:}"
  if [ -z "$user" ] || [ "$user" = "$BASIC_AUTH" ] || [ -z "$pass" ]; then
    echo "basic-auth: BASIC_AUTH must look like user:password" >&2
    exit 1
  fi
  umask 077
  printf '%s:{PLAIN}%s\n' "$user" "$pass" > /etc/nginx/htpasswd
  chown nginx:nginx /etc/nginx/htpasswd 2>/dev/null || true
  printf 'auth_basic "ReDoc";\nauth_basic_user_file /etc/nginx/htpasswd;\n' > "$CONF"
  echo "basic-auth: enabled for user '$user'"
else
  : > "$CONF"
  echo "basic-auth: disabled (set BASIC_AUTH=user:password to enable)"
fi
