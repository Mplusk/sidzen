# Russian VPS deployment

The shop is hosted on `95.181.212.53`. The authoritative DNS A records for
`sidzen.shop`, `www.sidzen.shop`, `сидзэн.рф` and `www.сидзэн.рф` must point to this address. The Russian-domain aliases redirect to `sidzen.shop`.
Leave other
domains and mail records unchanged.

Run `scripts/provision-container-runtime.sh` as root on Ubuntu 24.04. It installs
Docker and daily shop backups without changing SSH authentication or removing
ISPmanager. Authorize a deployment SSH key separately. Keep secrets only in
`/opt/3dprinta/shared/.env.production`, with mode `0600`.

On a host that actually uses ISPmanager, its Nginx keeps port 80. Install
`deploy/nginx/ispmanager-shop.conf` into `/etc/nginx/conf.d/`, validate the Nginx
configuration and reload it. Copy `deploy/compose-ispmanager.yaml` to
`/opt/3dprinta/shared/compose.override.yaml`. This routes shop HTTP through
loopback port 8080; Caddy terminates public HTTPS on port 443. The deployment
script retains this host-specific overlay for every release and rollback.
Only for an ISPmanager host with this layout, the release script also installs the separate
`deploy/nginx/ispmanager-sidzen-idn.conf` route with an Nginx validation and
reload; an existing independently changed alias route is not overwritten.

GitHub Actions builds the three application images on its runner, tags them by
commit SHA, and uploads them with the matching source archive. Production loads
these prebuilt images instead of building Next.js on the memory-constrained VPS.
It activates the release only after application, database, worker and backup
entrypoint checks. Old releases and shop-only image caches are cleaned only
after success; unrelated projects and persistent data volumes are preserved.
Before an image import, unused shop-only images (including orphaned migrators)
are removed while preserving every image of the current rollback release and
any image used by a container. Import requires enough room for unpacked layers,
compressed blobs and at least 512 MiB for database writes. Insufficient space
rejects the update before the working shop containers are changed.

CI secrets: `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_PRIVATE_KEY` and verified
`DEPLOY_KNOWN_HOSTS`. Never commit their values.

Before first application startup, restore the PostgreSQL backup and uploaded
product/model volumes. Preserve `AUTH_SECRET` and `INTEGRATION_ENCRYPTION_KEY`
from the previous environment so existing sessions and encrypted integration
settings remain usable. Confirm database health after PostgreSQL initialization
has finished, not during its temporary initialization server.

## Database access during initial setup and recovery

`DATABASE_URL` and `POSTGRES_PASSWORD` belong to the owner `3dprinta`. Only the
migrator uses the owner URL. The storefront and worker use the separate
`SIDZEN_RUNTIME_DATABASE_URL` login. PostgreSQL dumps do not include cluster
roles. Restore data with `pg_restore --no-owner --no-privileges` as `3dprinta`,
then apply the current migrations and runtime grants before starting the shop.

On an existing migrated database, run `python3 scripts/provision-runtime.py`
as root from the new release before switching to it. This generates a separate
password in the shared environment if needed, verifies the login, and grants
access to current and future application tables. If the role exists without
the matching URL, stop and recover the original setting from the protected
configuration backup. Do not reset the role or reuse the owner password.

For a new database or an offline recovery, use the verified release directory
with its image tag exported and the shared environment symlink in place.
Apply the host overlay as in manual Compose operations below if one exists.
The placeholder is scoped to the owner-only setup steps. It allows Compose
to validate the file even when an older environment lacks the runtime URL.

```bash
set -e
shop=(docker compose --project-name 3dprinta --env-file .env.production -f compose.yaml)
if [[ -f /opt/3dprinta/shared/compose.override.yaml ]]; then
  shop+=(-f /opt/3dprinta/shared/compose.override.yaml)
fi
SIDZEN_RUNTIME_DATABASE_URL=not-configured "${shop[@]}" up -d --wait db
# For recovery, import the validated dump here before applying migrations.
SIDZEN_RUNTIME_DATABASE_URL=not-configured "${shop[@]}" run -T --rm --no-deps \
  --entrypoint ./node_modules/.bin/prisma migrate migrate deploy
python3 scripts/provision-runtime.py
```

For an offline recovery, finish the privacy-ledger replay and checks described
in `docs/OPERATIONS.md` before permitting traffic. The admin restore controller
uses the owner migrator on the isolated candidate without running the seed,
then reapplies `scripts/grant-runtime.sql` before switching databases.

## Data location and backups

Set `PERSONAL_DATA_RF_STORAGE_CONFIRMED=true` only after verifying that the actual
database and backup storage are in Russia. This infrastructure setting does not
replace the operator's other personal-data compliance obligations. Do not enable
it on the previous foreign server. Keep the previous installation unchanged
until DNS cutover and the migrated database/files have been verified; prevent
parallel writes during the final cutover snapshot.

The cron job at 03:20 server time invokes `/usr/local/sbin/3dprinta-backup`.
Local archives under `/var/backups/3dprinta` include a PostgreSQL dump, uploaded
models and product images, the privacy ledger, and shop-specific configuration.
Up to 12 days of backups are kept, with a margin for the daily rotation.

To enable Yandex Disk uploads, install `age` and `rclone` and configure
`/opt/3dprinta/shared/backup` with mode `0700`. Store the authorized `rclone`
configuration as `yandex-rclone.conf` with mode `0600` and a remote named
`sidzen-backup`. `remote-path` contains that remote and the dedicated backup
folder. `age.recipient` contains the public encryption key. For the administrator
restore control, `restore.agekey` is stored in this directory with mode `0600`
and root ownership; keep a separate recovery copy outside the VPS and Yandex
Disk. The job uploads only the encrypted archive, checks the uploaded hash, and
rotates its own old backups in the folder.

To recover, decrypt with `age --decrypt -i RECOVERY_KEY ARCHIVE.tar.age`, extract
the tar into an empty directory, and run `sha256sum --check SHA256SUMS` there.
`release.txt` identifies the application revision. Review `configuration.tar.gz`
before installing the server-specific settings. Restore `database.dump` with
`pg_restore` into PostgreSQL and the other three archives into the matching
Docker volumes. Preserve the stored ownership and application secrets.

For manual Compose operations on the active release, select its immutable image
tag and the persistent host overlay explicitly:

```sh
cd /opt/3dprinta/current
export SHOP_IMAGE_TAG="$(basename "$(readlink -f /opt/3dprinta/current)")"
docker compose --env-file .env.production -f compose.yaml \
  -f /opt/3dprinta/shared/compose.override.yaml ps
```

The automated deployment sets this tag itself. Do not rebuild images or run
Compose without the host overlay on the production VPS.
