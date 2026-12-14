"""Convert DB-IP Country Lite CSV into the gateway's local IPv4/IPv6 range table.

IP Geolocation by DB-IP (https://db-ip.com/db/download/ip-to-country-lite).
Source data licensed under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/).
Only the updater makes HTTPS requests. No visitor information is sent to DB-IP.
"""
import datetime
import gzip
import hashlib
import http.client
import io
import os
from pathlib import Path
import re
import socket
import tempfile


TARGET = Path(__file__).with_name("policy") / "geo.bin"
MAGIC = b"SIDGEO1\n"
MIN_ROWS, MAX_ROWS = 400_000, 1_200_000
MAX_CSV = 80 << 20
MAPPED = b"\x00" * 10 + b"\xff\xff"


def fetch(host, path, limit):
    # Fixed hosts, standard certificate validation, no redirects.
    conn = http.client.HTTPSConnection(host, timeout=25)
    try:
        conn.request("GET", path, headers={"User-Agent": "SIDZEN-GeoIP/1.0 (+https://sidzen.shop/)"})
        with conn.getresponse() as response:
            if response.status != 200:
                raise OSError(f"{host} returned HTTP {response.status}")
            data = response.read(limit + 1)
            if not data or len(data) > limit:
                raise ValueError("Invalid DB-IP response size")
            return data
    finally:
        conn.close()


def release_info(page):
    # The published SHA1SUM refers to the uncompressed CSV, not the gzip archive.
    match = re.search(
        rb"SHA1SUM</dt>\s*<dd[^>]*>([a-fA-F0-9]{40})</dd>.{0,512}?"
        rb"https://download\.db-ip\.com/free/dbip-country-lite-(\d{4}-(?:0[1-9]|1[0-2]))\.csv\.gz",
        page, re.S)
    if not match:
        raise ValueError("No verifiable DB-IP CSV release found")
    return match[2].decode("ascii"), match[1].decode("ascii").lower()


def compile_ranges(archive, output, checksum):
    digest = hashlib.sha1(usedforsecurity=False)
    previous = b""
    countries = set()
    size = rows = written = 0
    families = set()
    with gzip.GzipFile(fileobj=io.BytesIO(archive)) as csv:
        while raw := csv.readline(129):
            size += len(raw)
            rows += 1
            if size > MAX_CSV or rows > MAX_ROWS or len(raw) > 128:
                raise ValueError("DB-IP CSV exceeds limits")
            digest.update(raw)
            first, last, country = raw.rstrip(b"\r\n").split(b",")
            if not re.fullmatch(rb"[A-Z]{2}", country):
                raise ValueError("Invalid country code")
            ipv6 = b":" in first
            family = socket.AF_INET6 if ipv6 else socket.AF_INET
            prefix = b"" if ipv6 else MAPPED
            low = prefix + socket.inet_pton(family, first.decode("ascii"))
            high = prefix + socket.inet_pton(family, last.decode("ascii"))
            if low > high:
                raise ValueError("Reversed address range")
            # DB-IP begins its IPv6 table with a ZZ range covering ::ffff:0:0/96.
            # Omit all unknowns. The lookup already returns ZZ for missing ranges.
            if country == b"ZZ":
                continue
            if low <= previous:
                raise ValueError("Unsorted or overlapping DB-IP ranges")
            output.write(low + high + country)
            previous = high
            countries.add(country)
            families.add(family)
            written += 1
    if digest.hexdigest() != checksum:
        raise ValueError("DB-IP CSV checksum mismatch")
    if (written < MIN_ROWS or len(countries) < 200 or len(families) != 2
            or not {b"CN", b"UA", b"RU"} <= countries):
        raise ValueError("Incomplete country database")
    return written


def installed_month(target):
    try:
        with target.open("rb") as current:
            header = current.read(16)
            rows, remainder = divmod(os.fstat(current.fileno()).st_size - 16, 34)
    except FileNotFoundError:
        return ""
    if (remainder or not MIN_ROWS <= rows <= MAX_ROWS or not header.startswith(MAGIC)
            or not re.fullmatch(rb"\d{4}-(?:0[1-9]|1[0-2])\n", header[8:])):
        return ""
    return header[8:15].decode("ascii")


def update(target=TARGET):
    today = datetime.datetime.now(datetime.timezone.utc).date()
    current = today.strftime("%Y-%m")
    installed = installed_month(target)
    if installed >= current:
        return
    release, checksum = release_info(fetch("db-ip.com", "/db/download/ip-to-country-lite", 512 << 10))
    # On a fresh install allow the preceding release until the new one appears.
    previous = (today.replace(day=1) - datetime.timedelta(days=1)).strftime("%Y-%m")
    if release not in (current, previous) or release <= installed:
        raise ValueError("Current DB-IP release not available yet")
    archive = fetch("download.db-ip.com", f"/free/dbip-country-lite-{release}.csv.gz", 16 << 20)
    pending = tempfile.NamedTemporaryFile(dir=target.parent, prefix=".geo-", delete=False)
    try:
        with pending:
            pending.write(MAGIC + release.encode("ascii") + b"\n")
            written = compile_ranges(archive, pending, checksum)
            pending.flush()
            os.chmod(pending.name, 0o644)
            os.fsync(pending.fileno())
        os.replace(pending.name, target)
    finally:
        Path(pending.name).unlink(missing_ok=True)
    print(f"Installed DB-IP Country Lite {release} with {written} ranges")


if __name__ == "__main__":
    update()
