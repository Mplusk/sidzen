#!/usr/bin/env python3
"""Provision the SIDZEN runtime login after owner migrations. Run as root."""
import fcntl
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import tempfile
from urllib.parse import unquote, urlsplit


ROOT = Path('/opt/3dprinta')
ENV = ROOT / 'shared/.env.production'
RUNTIME_KEY = 'SIDZEN_RUNTIME_DATABASE_URL'
RUNTIME = 'sidzen_runtime'
OWNER = '3dprinta'
EXEC = ['docker', 'exec', '-i', '3dprinta-db-1']
PSQL = ['psql', '-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-d', OWNER]


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def lock_file(path):
    # On a fresh host the deployment and backup jobs may run as the owner of
    # their directories. Creating a root-only lock would break those jobs.
    try:
        lock = path.open('x')
    except FileExistsError:
        return path.open('a')
    parent = path.parent.stat()
    os.fchown(lock.fileno(), parent.st_uid, parent.st_gid)
    return lock


def db_password(url, user):
    parsed = urlsplit(url)
    password = unquote(parsed.password or '')
    require(parsed.scheme in ('postgresql', 'postgres') and parsed.username == user
            and parsed.hostname == 'db' and parsed.port in (None, 5432)
            and parsed.path == '/3dprinta' and not parsed.fragment
            and password and not any(c in password for c in '\n\r\0'),
            'Unexpected SIDZEN database connection settings.')
    if user == RUNTIME:
        require(parsed.query in ('', 'schema=public') and re.fullmatch(r'[0-9a-f]{64}', password),
                'Runtime URL does not match the provisioned format.')
    return password


def query(user, password, sql):
    # Verify the same TCP credentials used by Prisma. Supply the password only
    # over stdin, never in the docker command, output, or database statement.
    command = EXEC + ['sh', '-ec', 'IFS= read -r PGPASSWORD; export PGPASSWORD; exec "$@"',
                      'sh', *PSQL, '-h', 'db', '-U', user, '-c', sql]
    return subprocess.run(command, input=password + '\n', text=True, capture_output=True,
                          timeout=20, check=True).stdout.strip()


def save_url(original, info, password):
    checked = ENV.read_text()
    require(checked == original and ENV.stat().st_ino == info.st_ino,
            'Environment changed during provisioning.')
    with tempfile.NamedTemporaryFile(mode='w', dir=ENV.parent, delete=False) as output:
        path = Path(output.name)
        try:
            os.fchown(output.fileno(), info.st_uid, info.st_gid)
            output.write(original)
            if not original.endswith('\n'):
                output.write('\n')
            output.write(f'{RUNTIME_KEY}=postgresql://{RUNTIME}:{password}@db:5432/3dprinta?schema=public\n')
            output.flush()
            os.fsync(output.fileno())
            os.replace(path, ENV)
        finally:
            path.unlink(missing_ok=True)


def provision():
    info = ENV.lstat()
    require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600,
            'Expected a private regular .env.production with mode 0600.')
    original = ENV.read_text()
    values = {}
    for line in original.splitlines():
        match = re.match(r'^\s*(?:export\s+)?(DATABASE_URL|POSTGRES_PASSWORD|SIDZEN_RUNTIME_DATABASE_URL)\s*=(.*)$', line)
        if match:
            key, value = match[1], match[2].strip()
            require(key not in values and value, 'Expected one value for each database setting.')
            if len(value) > 1 and value[0] == value[-1] and value[0] in ('"', "'"):
                value = value[1:-1]
            values[key] = value
    owner_password = db_password(values.get('DATABASE_URL', ''), OWNER)
    require(owner_password == values.get('POSTGRES_PASSWORD'), 'Owner credentials disagree.')
    grants = Path(__file__).with_name('grant-runtime.sql').read_bytes()
    state = query(OWNER, owner_password, """
        SELECT EXISTS (SELECT FROM pg_roles WHERE rolname='sidzen_runtime')
        WHERE current_user = '3dprinta' AND to_regclass('public._prisma_migrations') IS NOT NULL
          AND EXISTS (SELECT FROM pg_database WHERE datname=current_database()
                      AND pg_get_userbyid(datdba)=current_user)
    """)
    require(state in ('t', 'f'), 'Run owner migrations before provisioning runtime access.')
    if RUNTIME_KEY in values:
        password = db_password(values[RUNTIME_KEY], RUNTIME)
        require(password != owner_password, 'Runtime and owner credentials must differ.')
    else:
        require(state == 'f', 'Existing sidzen_runtime without a configured URL. No changes made.')
        password = secrets.token_hex(32)
        # Stage credentials first. A retry can complete an interrupted CREATE
        # without having to rotate any credential or take over an unknown role.
        save_url(original, info, password)
    if state == 'f':
        # psql \password generates the SCRAM verifier on the client. No password
        # literal appears in a SQL statement, even with server statement logging.
        command = EXEC + PSQL + ['-U', OWNER, '-c', 'BEGIN',
            '-c', "SET LOCAL password_encryption = 'scram-sha-256'",
            '-c', 'CREATE ROLE sidzen_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',
            '-c', r'\password sidzen_runtime', '-c', 'COMMIT']
        subprocess.run(command, input=(password + '\n') * 2, text=True, capture_output=True,
                       timeout=20, check=True)
    require(query(RUNTIME, password, 'SELECT current_user') == RUNTIME, 'Unexpected runtime login.')
    subprocess.run(EXEC + PSQL + ['-U', OWNER], input=grants, capture_output=True,
                   timeout=45, check=True)
    print('SIDZEN runtime credentials and grants verified.')


if __name__ == '__main__':
    require(os.geteuid() == 0, 'Run as root.')
    os.umask(0o077)
    try:
        with lock_file(ROOT / 'deploy.lock') as deploy, lock_file(Path('/var/backups/3dprinta/.backup.lock')) as backup:
            for lock in (deploy, backup):
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            provision()
    except BlockingIOError:
        raise SystemExit('A deployment, restore or backup is in progress.')
    except (OSError, ValueError, subprocess.SubprocessError):
        raise SystemExit('Runtime provisioning failed. Check the storage, database credentials and role settings.')
