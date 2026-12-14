"""Offline tests of the exact on-disk database format shared with the Go gateway."""
import datetime
import gzip
import hashlib
import io
from pathlib import Path
import struct
import tempfile
import unittest
from unittest import mock

import update_geo as geo


MONTH = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m")
V4 = b"1.0.0.0,1.0.0.255,CN\n2.0.0.0,2.0.0.255,UA\n3.0.0.0,3.0.0.255,RU\n"
V6 = b"::,1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff,ZZ\n" + b"".join(
    f"2001:db8::{i:x},2001:db8::{i:x},{chr(65+i//26)}{chr(65+i%26)}\n".encode()
    for i in range(201))
CSV = V4 + V6


def checksum(data):
    return hashlib.sha1(data, usedforsecurity=False).hexdigest()


def metadata(month=MONTH):
    return (f'SHA1SUM</dt>\n<dd class="small">{checksum(CSV)}</dd>\n'
            f'<a href="https://download.db-ip.com/free/dbip-country-lite-{month}.csv.gz">').encode()


class UpdateGeoTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "geo.bin"
        small = mock.patch.object(geo, "MIN_ROWS", 2)
        small.start()
        self.addCleanup(small.stop)

    def test_atomically_installs_both_families_once_per_month(self):
        with mock.patch.object(geo, "fetch", side_effect=[metadata(), gzip.compress(CSV)]) as fetch:
            geo.update(self.path)
            geo.update(self.path)
            self.assertEqual(fetch.call_count, 2)
        data = self.path.read_bytes()
        self.assertEqual(data[:16], f"SIDGEO1\n{MONTH}\n".encode())
        rows = list(struct.iter_unpack("!16s16s2s", data[16:]))
        self.assertEqual(len(rows), 204)
        self.assertEqual(rows[0], (bytes.fromhex("00"*10 + "ffff01000000"),
                                   bytes.fromhex("00"*10 + "ffff010000ff"), b"CN"))
        self.assertEqual(rows[3][0], bytes.fromhex("20010db8" + "00"*12))
        self.assertTrue(all(b[0] > a[1] for a, b in zip(rows, rows[1:])))

    def test_bad_release_preserves_previous_copy_and_cleans_up(self):
        old = b"SIDGEO1\n2020-01\n" + b"0"*68
        self.path.write_bytes(old)
        for responses in ([OSError("network")], [b"invalid metadata"], [metadata("2020-01")],
                          [metadata(), gzip.compress(CSV)[:-2]],
                          [metadata(), gzip.compress(CSV.replace(b",RU", b",US"))]):
            with mock.patch.object(geo, "fetch", side_effect=responses):
                with self.assertRaises((ValueError, EOFError, OSError)):
                    geo.update(self.path)
            self.assertEqual(self.path.read_bytes(), old)
            self.assertEqual(list(self.path.parent.iterdir()), [self.path])

    def test_invalid_ranges_and_incomplete_coverage_rejected(self):
        for csv in [V4, V6, CSV.replace(b",UA", b",DE"), CSV.replace(b",UA", b",ua"),
                    CSV.replace(b"1.0.0.0,", b"1.0.1.0,"), CSV.replace(b"2.0.0.0,", b"1.0.0.255,"),
                    CSV.replace(b"1.0.0.0,", b"999.0.0.0,"), b"a"*129 + b"\n" + CSV]:
            with self.assertRaises((ValueError, OSError)):
                geo.compile_ranges(gzip.compress(csv), io.BytesIO(), checksum(csv))
        with mock.patch.object(geo, "MAX_CSV", 100), self.assertRaises(ValueError):
            geo.compile_ranges(gzip.compress(CSV), io.BytesIO(), checksum(CSV))

    def test_rejects_redirects_and_oversized_downloads(self):
        for status in (301, 404, 200):
            with mock.patch.object(geo.http.client, "HTTPSConnection") as https:
                response = https.return_value.getresponse.return_value.__enter__.return_value
                response.status = status
                response.read.return_value = b"x"*11
                with self.assertRaises(OSError if status != 200 else ValueError):
                    geo.fetch("db-ip.com", "/test", 10)
                https.return_value.close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
