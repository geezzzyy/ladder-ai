#!/bin/sh
# Runs the seal and job-limit tests the way a real server runs ladder: as an ordinary user that has been
# handed a control group of its own (what systemd's Delegate=yes does). Meant for a throwaway privileged
# container with the repository at /w:
#
#   docker run --rm --privileged --cgroupns=private -v "$PWD":/w -w /w node:22-bookworm-slim sh scripts/test-as-service-user.sh
#
# As root these tests prove less: root can do things the service's user cannot, in both directions.
set -eu
apt-get update -qq && apt-get install -y -qq bubblewrap >/dev/null
# The same user id as the files' owner, so the tests can write where the build did.
useradd --create-home --uid "$(stat -c %u /w)" svc 2>/dev/null || useradd --create-home svc
mkdir /sys/fs/cgroup/init
for p in $(cat /sys/fs/cgroup/cgroup.procs); do echo "$p" > /sys/fs/cgroup/init/cgroup.procs 2>/dev/null || true; done
echo "+memory +pids +cpu" > /sys/fs/cgroup/cgroup.subtree_control
mkdir /sys/fs/cgroup/svc
chown -R svc /sys/fs/cgroup/svc
exec sh -c 'echo $$ > /sys/fs/cgroup/svc/cgroup.procs && exec runuser -u svc -- env HOME=/home/svc LADDER_REQUIRE_LIMITS=1 LADDER_REQUIRE_SEAL=1 node_modules/.bin/vitest run src/limits.test.ts src/seal.test.ts --testTimeout=60000'
