#!/bin/sh
# Sets up a fresh Debian 12 server to run Ladder AI for other people.
#
#   sudo sh deploy/setup.sh app.example.com "Ladder AI <signin@example.com>" [example-sites.com]
#
# The third argument is optional: a SECOND domain, under which people's published sites are served
# (mama-put.example-sites.com). Leave it out and nobody can publish.
#
# Safe to run again: it updates what is there and never touches people's work
# or an existing config. It does NOT put any key on the machine; it tells you
# where yours go at the end.
#
# What it sets up, and why:
#   - a user called "ladder" with no password and no sudo: the service never runs as root
#   - Node 22, bubblewrap (the box each job runs in), Chromium (opens people's pages to check them),
#     OpenCode (the agent), Caddy (https) and sqlite3 (backups)
#   - ladder itself in /opt/ladder, owned by root, so the service cannot change its own program
#   - a systemd service with Delegate=yes, which is what lets ladder cap each job's memory and processes
#   - https through Caddy, which gets and renews the certificate by itself; and, with a sites domain,
#     a certificate for each published site the first time someone visits it
#   - a firewall open only for ssh and the web
#   - a backup of accounts and projects every night, kept for 14 days
set -eu

DOMAIN="${1:-}"
MAIL_FROM="${2:-}"
SITES="${3:-}"
REPO="${LADDER_REPO:-https://github.com/geezzzyy/ladder-ai.git}"
HERE="$(cd "$(dirname "$0")" && pwd)"

[ "$(id -u)" = 0 ] || { echo "Run this with sudo." >&2; exit 1; }
case "$DOMAIN" in *.*) ;; *) echo 'usage: sudo sh setup.sh <address, e.g. app.example.com> "<sender, e.g. Ladder AI <signin@example.com>>"' >&2; exit 1 ;; esac
case "$MAIL_FROM" in *@*) ;; *) echo "The second argument is who sign-in emails come from, e.g. \"Ladder AI <signin@$DOMAIN>\"." >&2; exit 1 ;; esac
if [ -n "$SITES" ]; then
  case "$SITES" in *.*) ;; *) echo "The third argument is the domain published sites live under, e.g. example-sites.com." >&2; exit 1 ;; esac
  # Under the app's own name a published page could reach people's sign-in to the app.
  case "$DOMAIN" in "$SITES"|*".$SITES") echo "Published sites need a domain that is not $DOMAIN or part of it. Register a second one." >&2; exit 1 ;; esac
  case "$SITES" in *".$DOMAIN") echo "Published sites need a domain that is not under $DOMAIN. Register a second one." >&2; exit 1 ;; esac
fi
. /etc/os-release
[ "${ID:-}" = debian ] && [ "${VERSION_ID:-}" = 12 ] || { echo "This script is written for Debian 12 and this is ${PRETTY_NAME:-something else}. Stopping rather than guess." >&2; exit 1; }
# Without systemd (a container used to try this script out) everything is installed and nothing is started.
if [ -d /run/systemd/system ]; then LIVE=1; else LIVE=0; echo "systemd is not running here: installing only, starting nothing."; fi

say() { printf '\n== %s\n' "$1"; }

say "Packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg git bubblewrap chromium caddy sqlite3 ufw rsync python3 >/dev/null
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  # Debian 12's own Node is too old; this is NodeSource's package source, checked against its signing key.
  mkdir -p /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
  apt-get update -qq
  apt-get install -y -qq nodejs >/dev/null
fi
npm install -g --silent pnpm@9 opencode-ai >/dev/null
echo "node $(node --version), opencode $(opencode --version 2>/dev/null || echo '?'), bubblewrap $(bwrap --version | cut -d' ' -f2)"

say "The ladder user"
id ladder >/dev/null 2>&1 || useradd --create-home --shell /usr/sbin/nologin ladder
chmod 700 /home/ladder

say "Ladder itself, in /opt/ladder"
if [ -d /opt/ladder/.git ]; then git -C /opt/ladder pull -q --ff-only
else git clone -q "$REPO" /opt/ladder
fi
(cd /opt/ladder && pnpm install --frozen-lockfile --silent >/dev/null && pnpm build >/dev/null)
ln -sf /opt/ladder/dist/cli.js /usr/local/bin/ladder
chmod 755 /opt/ladder/dist/cli.js
echo "ladder $(ladder --version)"

say "Config"
CONF=/home/ladder/.ladder
install -d -o ladder -g ladder -m 700 "$CONF"
if [ -f "$CONF/config.json" ]; then echo "Keeping the existing $CONF/config.json."
else
  # The starting prices and allowances are placeholders: set them before taking money.
  DOMAIN="$DOMAIN" MAIL_FROM="$MAIL_FROM" SITES="$SITES" node -e '
    const c = JSON.parse(require("fs").readFileSync("/opt/ladder/ladder.config.json", "utf8"));
    c.sealAgent = true;
    c.openRouterFreeDailyRequests = 1000;
    // Models that need no key reach the internet by themselves, which a sealed job cannot do.
    for (const t of c.ladder) t.models = t.models.filter((m) => !m.startsWith("opencode/"));
    c.ladder = c.ladder.filter((t) => t.models.length > 0);
    c.hosted = { nairaPerUsd: 1600, margin: 1.3, freeDailyNaira: 80, freeDailyTotalNaira: 2400, publicUrl: "https://" + process.env.DOMAIN, mailFrom: process.env.MAIL_FROM };
    if (process.env.SITES) c.hosted.sitesDomain = process.env.SITES;
    process.stdout.write(JSON.stringify(c, null, 2) + "\n");
  ' > "$CONF/config.json"
  chown ladder:ladder "$CONF/config.json"; chmod 600 "$CONF/config.json"
fi
if [ ! -f "$CONF/.env" ]; then
  printf '%s\n' '# Keys for Ladder AI. Only the ladder user can read this file.' 'OPENROUTER_API_KEY=replace-me' 'RESEND_API_KEY=replace-me' '# PAYSTACK_SECRET_KEY=sk_test_...   (and add "payments": "paystack" to hosted in config.json)' > "$CONF/.env"
  chown ladder:ladder "$CONF/.env"; chmod 600 "$CONF/.env"
fi

say "Service"
install -m 644 "$HERE/ladder.service" /etc/systemd/system/ladder.service
install -m 755 "$HERE/backup.sh" /usr/local/sbin/ladder-backup
install -m 644 "$HERE/ladder-backup.service" "$HERE/ladder-backup.timer" /etc/systemd/system/
install -d -o root -g root -m 700 /var/backups/ladder

say "https"
if [ -n "$SITES" ]; then
  # A certificate for each site, fetched the first time it is visited. Caddy asks ladder first whether the
  # name is a real site, so nobody can make this server fetch certificates for names that are not.
  cat > /etc/caddy/Caddyfile <<CADDY
{
	on_demand_tls {
		ask http://127.0.0.1:4477/api/site/known
	}
}
$DOMAIN {
	encode gzip
	reverse_proxy 127.0.0.1:4477
}
*.$SITES {
	tls {
		on_demand
	}
	encode gzip
	reverse_proxy 127.0.0.1:4477
}
CADDY
  grep -q '"sitesDomain"' "$CONF/config.json" || echo "NOTE: $CONF/config.json was kept as it was. To let people publish, add  \"sitesDomain\": \"$SITES\"  under \"hosted\"."
else
  printf '%s {\n\tencode gzip\n\treverse_proxy 127.0.0.1:4477\n}\n' "$DOMAIN" > /etc/caddy/Caddyfile
fi

if [ "$LIVE" = 1 ]; then
  say "Firewall"
  ufw allow OpenSSH >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null
  ufw --force enable >/dev/null
  systemctl daemon-reload
  systemctl enable -q --now ladder-backup.timer
  systemctl reload caddy 2>/dev/null || systemctl restart caddy
  systemctl enable -q ladder
fi

cat <<DONE

Installed. Three things are left, and they are yours to do:

1. Point $DOMAIN at this server's address (an A record), if it is not already.${SITES:+
   Point *.$SITES at it too (an A record for the name "*").}
2. Put your keys in $CONF/.env:
       sudo -u ladder nano $CONF/.env
   OPENROUTER_API_KEY from https://openrouter.ai/keys, RESEND_API_KEY from https://resend.com/api-keys.
   (The address in "$MAIL_FROM" must be on a domain you have verified with Resend.)
3. Start it, and look at what it says:
       sudo systemctl restart ladder && sudo journalctl -u ladder -n 20 --no-pager

Then open https://$DOMAIN. Prices and free allowances are in $CONF/config.json under "hosted".
Backups go to /var/backups/ladder every night. They are on this same machine: to survive losing the
machine, write a destination that rsync understands (user@host:folder) into /etc/ladder-backup-target.
DONE
