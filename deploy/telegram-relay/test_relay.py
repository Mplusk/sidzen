import asyncio
import importlib
import os
import unittest
from unittest.mock import patch
import relay


class RelayPolicy(unittest.TestCase):
    def test_new_vps_allowed_old_vps_and_other_sources_rejected(self):
        request = b"CONNECT api.telegram.org:443 HTTP/1.1"
        with patch.dict(os.environ):
            os.environ.pop("SHOP_SOURCE_IPS", None)
            os.environ.pop("SHOP_SOURCE_IP", None)
            importlib.reload(relay)
            self.assertEqual(relay.ALLOWED_IPS, frozenset({"95.181.212.53"}))
            self.assertTrue(relay.permitted("95.181.212.53", request))
            self.assertFalse(relay.permitted("92.63.101.127", request))
            self.assertFalse(relay.permitted("198.51.100.1", request))

    def test_only_exact_source_and_destination(self):
        source = next(iter(relay.ALLOWED_IPS))
        self.assertTrue(relay.permitted(source, b"CONNECT api.telegram.org:443 HTTP/1.1"))
        for target in [b"CONNECT example.com:443 HTTP/1.1", b"CONNECT api.telegram.org:80 HTTP/1.1", b"GET https://api.telegram.org/ HTTP/1.1", b"CONNECT api.telegram.org.evil:443 HTTP/1.1"]:
            self.assertFalse(relay.permitted(source, target))
        self.assertFalse(relay.permitted("198.51.100.1", b"CONNECT api.telegram.org:443 HTTP/1.1"))


class RelayNetwork(unittest.IsolatedAsyncioTestCase):
    async def test_unlisted_source_is_rejected_before_tunneling(self):
        with patch.object(relay, "ALLOWED_IPS", frozenset({"95.181.212.53"})):
            server = await asyncio.start_server(relay.handle, "127.0.0.1", 0, limit=4096)
            async with server:
                reader, writer = await asyncio.open_connection("127.0.0.1", server.sockets[0].getsockname()[1])
                self.assertIn(b"403 Forbidden", await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 2))
                writer.close()
                await writer.wait_closed()
        self.assertEqual(relay.active, 0)

    async def test_rejected_request_never_opens_upstream(self):
        with patch.object(relay, "ALLOWED_IPS", frozenset({"127.0.0.1"})):
            server = await asyncio.start_server(relay.handle, "127.0.0.1", 0, limit=4096)
            async with server:
                reader, writer = await asyncio.open_connection("127.0.0.1", server.sockets[0].getsockname()[1])
                writer.write(b"CONNECT example.com:443 HTTP/1.1\r\nHost: example.com\r\n\r\n")
                await writer.drain()
                self.assertIn(b"403 Forbidden", await asyncio.wait_for(reader.read(), 2))
                writer.close()
                await writer.wait_closed()
        self.assertEqual(relay.active, 0)


if __name__ == "__main__":
    unittest.main()
