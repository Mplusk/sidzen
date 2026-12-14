// Isolated Docker QA only. Mount this file in the Node 22 mock (network alias
// app), run "node /qa.cjs serve", then "node /qa.cjs monitor|enforce|failopen"
// in that same container. No DNS lookup of the storefront, redirects or secrets.
/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { lookup } = require("node:dns/promises");
const http = require("node:http");

const phase = process.argv[2] || "monitor";
const limit = 2 * 1024 * 1024;
const smoke = "/crowdsec-test-NtktlJHV4TfBSK3wvlhiOBnl";
const control = "/__mock_counts";
const digest = data => createHash("sha256").update(data).digest("hex");

function serve() {
  const instance = randomUUID();
  const counts = new Map();
  http.createServer((req, res) => {
    if (req.url === "/api/health/") return res.writeHead(200).end();
    const id = req.headers["x-qa-id"];
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) {
      res.writeHead(400).end();
      return;
    }
    const count = counts.get(id) || { attempts: 0, completed: 0 };
    const reply = data => {
      res.writeHead(200, { "content-type": "application/json", "x-qa-instance": instance });
      res.end(JSON.stringify(data));
    };
    if (req.url === control && req.socket.remoteAddress === "127.0.0.1") {
      reply(count);
      return;
    }
    count.attempts++;
    counts.set(id, count);
    const hash = createHash("sha256");
    let bytes = 0;
    req.on("data", chunk => {
      bytes += chunk.length;
      hash.update(chunk);
    });
    req.on("error", () => res.destroy());
    req.on("end", () => {
      count.completed++;
      const h = req.headers;
      reply({
        path: req.url, method: req.method, bytes, sha256: hash.digest("hex"),
        type: h["content-type"], signature: h["x-qa-signature"], cookie: h.cookie,
        host: h.host, forwardedHost: h["x-forwarded-host"], scheme: h["x-forwarded-proto"],
        client: h["x-sidzen-client-ip"], real: h["x-real-ip"], xff: h["x-forwarded-for"],
        internalProtocol: h["x-sidzen-http-protocol"],
        hasPrivateHeaders: Object.keys(h).some(k => k.startsWith("x-crowdsec-") || k === "forwarded"),
        chunked: h["transfer-encoding"] === "chunked",
      });
    });
  }).listen(3000, "0.0.0.0", () => console.log("QA mock ready"));
}

function request(address, id, path, body, type, chunked = false) {
  const local = address === "127.0.0.1";
  const headers = { "x-qa-id": id };
  if (!local) {
    headers.host = "sidzen.shop";
    headers.cookie = "qa=synthetic";
    headers["user-agent"] = "SIDZEN-QA/1.0";
    if (body) {
      headers["content-type"] = type;
      headers["x-qa-signature"] = digest(body);
      if (chunked) headers["transfer-encoding"] = "chunked";
      else headers["content-length"] = body.length;
    }
  }
  return new Promise((resolve, reject) => {
    let source;
    const req = http.request({
      hostname: address, port: local ? 3000 : 8080, headers, path,
      method: body ? "POST" : "GET", agent: false, signal: AbortSignal.timeout(15000),
    }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const instance = res.headers["x-qa-instance"];
        try {
          resolve({
            status: res.statusCode, instance, source, retry: res.headers["retry-after"],
            data: instance ? JSON.parse(Buffer.concat(chunks).toString()) : null,
          });
        } catch (e) { reject(e); }
      });
    });
    req.on("socket", s => s.once("connect", () => { source = s.localAddress; }));
    req.on("error", reject);
    if (chunked) {
      for (let i = 0; i < body.length; i += 65536) req.write(body.subarray(i, i + 65536));
      req.end();
    } else req.end(body);
  });
}

function multipart(size) {
  const boundary = "sidzen-qa-boundary";
  return {
    type: "multipart/form-data; boundary=" + boundary,
    body: Buffer.concat([
      Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="qa.txt"\r\nContent-Type: text/plain\r\n\r\n'),
      Buffer.alloc(size, 97),
      Buffer.from('\r\n--' + boundary + '--\r\n'),
    ]),
  };
}

async function run() {
  assert(["monitor", "enforce", "failopen", "limits", "assets"].includes(phase), "invalid QA phase");
  const local = id => request("127.0.0.1", id, control);
  const { instance } = await local(randomUUID());
  assert(instance, "run inside the mock container");
  const { address } = await lookup("edge", { family: 4 });
  assert.match(address, /^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)/, "edge must be on the private test network");

  async function check(name, path, { body, type, chunked, status = 200 } = {}) {
    const id = randomUUID();
    const result = await request(address, id, path, body, type, chunked);
    assert.equal(result.status, status, name + " HTTP " + result.status);
    const { data: count } = await local(id);
    if (status !== 200) {
      assert.equal(count.completed, 0, name + " reached origin");
      if (status !== 413) assert.equal(count.attempts, 0, name + " reached origin");
    } else {
      assert.equal(result.instance, instance, "edge did not reach this mock");
      assert.deepEqual(count, { attempts: 1, completed: 1 }, name + " duplicated");
      const v = result.data;
      assert.equal(v.path, path);
      assert.equal(v.method, body ? "POST" : "GET");
      assert.equal(v.bytes, body?.length || 0);
      assert.equal(v.sha256, digest(body || ""));
      assert.equal(v.type, type);
      assert.equal(v.signature, body ? digest(body) : undefined);
      assert.equal(v.cookie, "qa=synthetic");
      assert.equal(v.host, "sidzen.shop");
      assert.equal(v.forwardedHost, "sidzen.shop");
      assert(result.source);
      for (const ip of [v.client, v.real, v.xff]) assert.equal(ip, result.source, "incorrect forwarded IP");
      assert.equal(v.hasPrivateHeaders, false);
      if (phase !== "failopen") {
        assert.equal(v.internalProtocol, undefined);
        assert.equal(v.scheme, "https");
      } else {
        assert([undefined, "HTTP/1.1"].includes(v.internalProtocol));
        assert(["http", "https"].includes(v.scheme));
      }
    }
    console.log("PASS", phase, name, status, "attempts", count.attempts, "completed", count.completed);
  }

  // Confirm the exact mock identity before sending any synthetic POSTs.
  await check("home", "/");
  if (phase === "assets") {
    const batch = Array.from({ length: 24 }, (_, i) => check("asset", "/_next/static/chunks/qa-" + i + ".js"));
    await Promise.all([...batch, check("cart during page load", "/cart/")]);
    return;
  }
  if (phase === "limits") {
    // Test only against this private mock. No login data, no real account.
    let hit = false;
    for (let i = 0; i < 16; i++) {
      const id = randomUUID();
      const reply = await request(address, id, "/login/");
      if (reply.status === 429) {
        assert(Number(reply.retry) >= 1);
        assert.equal((await local(id)).data.attempts, 0);
        hit = true;
        break;
      }
      assert.equal(reply.instance, instance);
    }
    assert(hit, "missing throttle");
    await check("cart independent of auth", "/cart/");
    // Fixtures map these harmless paths to the two Caddy denial groups.
    for (let i = 0; i < 6; i++)
      await check("blocked fixture", i % 2 ? "/qa-denied-a" : "/qa-denied-b", { status: 404 });
    await check("temporary ban", "/catalog/", { status: 403 });
    await check("exempt callback", "/api/payments/yookassa/", { type: "application/json", body: Buffer.from("{}") });
    return;
  }
  await check("catalog", "/catalog/?q=%D0%94%D0%BE%D0%BC&sort=a%2Bb&sort=b");
  await check("admin", "/admin/");
  await check("catalog filters", "/catalog/?q=" + encodeURIComponent("Полотенце 50×90, лён & хлопок") + "&_rsc=demo");
  await check("delivery lookup", "/api/delivery/ozon/points/?city=" + encodeURIComponent("Санкт-Петербург") + "&zoom=13");
  await check("login form", "/login/", {
    type: "application/x-www-form-urlencoded", body: Buffer.from("email=qa%40example.test&returnTo=%2Faccount%2F"),
  });
  await check("cart action", "/cart/", { type: "text/plain;charset=UTF-8", body: Buffer.from('[{"qty":2}]') });
  await check("checkout action", "/checkout/", { type: "application/json", body: Buffer.from(JSON.stringify({
    recipient: "О’Коннор", comment: "Дом 12/1, кв. 8. Позвоните за 10 мин.", gift: "Чай & кофе",
  })) });
  await check("checkout form", "/checkout/", {
    type: "multipart/form-data; boundary=sidzen-qa",
    body: Buffer.from('--sidzen-qa\r\nContent-Disposition: form-data; name="1_name"\r\n\r\nО’Коннор\r\n--sidzen-qa--\r\n'),
  });
  await check("checkout contact", "/checkout/", {
    type: "application/x-www-form-urlencoded", body: Buffer.from("name=" + encodeURIComponent("О’Коннор")),
  });
  await check("admin action", "/admin/products/qa/", { type: "application/json", body: Buffer.from(JSON.stringify({
    title: "Светильник «Бутон»", description: "3D-печать. Размер 12 x 11 см, E14. Для дома и офиса.",
  })) });
  await check("social", "/api/auth/social/yandex/callback/?code=demo&state=demo");
  await check("payment", "/api/payments/yookassa/", {
    type: "application/json", body: Buffer.from('{ "type": "qa", "note": "тест" }\r\n'),
  });
  await check("multipart", "/account/reviews/", multipart(16000));
  await check("large multipart", "/admin/products/qa/", multipart(limit + 12345));
  await check("large chunked", "/account/reviews/", { ...multipart(limit + 54321), chunked: true });
  await check("standard limit", "/checkout/", { type: "text/plain", body: Buffer.alloc(limit, 97) });
  await check("over limit", "/checkout/", { type: "text/plain", body: Buffer.alloc(limit + 1, 97), status: 413 });
  await check("chunked over limit", "/checkout/", { type: "text/plain", body: Buffer.alloc(limit + 1, 97), chunked: true, status: 413 });
  await check("CrowdSec test rule", smoke, { status: phase === "enforce" ? 403 : 200 });
}

if (phase === "serve") serve();
else run().catch(error => {
  console.error("QA failed", phase, error.message);
  process.exitCode = 1;
});
