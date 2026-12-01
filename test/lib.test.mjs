import test from "node:test";
import assert from "node:assert/strict";

import http from "node:http";

import {
  SERVICES,
  classifySamples,
  minecraftStatusUrl,
  BetterStackClient,
  probeNetherNet,
  reportIsOpen,
  signalingErrorCode,
} from "../lib.mjs";

const service = SERVICES[0];
const online = (latency) => ({
  verdict: "online",
  evidenceCode: "status_response",
  latency,
});

test("Bedrock entries probe NetherNet signaling over HTTPS on port 26666", () => {
  const bedrock = SERVICES.filter((entry) => entry.edition === "bedrock");
  assert.deepEqual(
    bedrock.map((entry) => entry.signalingUrl),
    [
      "https://playbe.unmcserver.com:26666/v1/join",
      "https://la.playbe.unmcserver.com:26666/v1/join",
    ],
  );
  assert.ok(bedrock.every((entry) => entry.transport === "nethernet"));
});

test("Java entries still use the MinecraftStatus.com Java probe", () => {
  const java = SERVICES.find((entry) => entry.key === "je-beijing");
  assert.equal(
    minecraftStatusUrl(java),
    "https://minecraftstatus.com/api/status/java/playje.unmcserver.com",
  );
});

async function withServer(handler, run) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    return await run(`http://127.0.0.1:${port}/v1/join`);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

const probeAt = (signalingUrl, timeoutMs) =>
  probeNetherNet({ signalingUrl }, { request: http.request, timeoutMs });

test("a valid /v1/join answer is an online status response", async () => {
  const sample = await withServer(
    (req, res) => {
      res.setHeader("content-type", "application/json");
      res.end('{"name":"UN","protocol":2225,"version":"1.26.60","level":"SGU","players":1,"maxPlayers":10,"gameType":1}');
    },
    (url) => probeAt(url),
  );
  assert.equal(sample.verdict, "online");
  assert.equal(sample.evidenceCode, "status_response");
  assert.ok(Number.isFinite(sample.latency));
  assert.equal(sample.server.version, "1.26.60");
  assert.equal(sample.server.players, 1);
});

test("a gateway error from the signaling proxy counts as downtime", async () => {
  const sample = await withServer(
    (req, res) => {
      res.statusCode = 502;
      res.end("bad gateway");
    },
    (url) => probeAt(url),
  );
  assert.equal(sample.evidenceCode, "signaling_http_error");
  assert.equal(sample.httpStatus, 502);
  assert.equal(classifySamples(service, [sample, sample]).status, "downtime");
});

test("a non-NetherNet answer is an invalid payload", async () => {
  const sample = await withServer(
    (req, res) => res.end("<html>blocked</html>"),
    (url) => probeAt(url),
  );
  assert.equal(sample.evidenceCode, "invalid_payload");
});

test("a silent signaling port times out", async () => {
  const sample = await withServer(
    () => {},
    (url) => probeAt(url, 300),
  );
  assert.equal(sample.evidenceCode, "timeout");
  assert.equal(sample.verdict, "offline");
});

test("a closed signaling port is refused", async () => {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  const sample = await probeAt(`http://127.0.0.1:${port}/v1/join`);
  assert.equal(sample.evidenceCode, "connection_refused");
});

test("certificate problems count as target failures", () => {
  assert.equal(signalingErrorCode({ code: "CERT_HAS_EXPIRED" }), "tls_error");
  assert.equal(signalingErrorCode({ code: "ERR_TLS_CERT_ALTNAME_INVALID" }), "tls_error");
  assert.equal(signalingErrorCode({ code: "EAI_AGAIN" }), "probe_request_failed");
});

test("two healthy samples resolve the component", () => {
  assert.equal(classifySamples(service, [online(450), online(520)]).status, "resolved");
});

test("two slow samples degrade the component", () => {
  assert.equal(classifySamples(service, [online(1700), online(1600)]).status, "degraded");
});

test("two target timeouts mark downtime", () => {
  const timeout = { verdict: "unknown", evidenceCode: "timeout", latency: null };
  assert.equal(classifySamples(service, [timeout, timeout]).status, "downtime");
});

test("probe-provider failures do not change public status", () => {
  const providerFailure = {
    verdict: "unknown",
    evidenceCode: "rate_limited",
    latency: null,
  };
  assert.equal(
    classifySamples(service, [providerFailure, providerFailure]).status,
    "unchanged",
  );
});

test("mixed samples do not cause status flapping", () => {
  assert.equal(classifySamples(service, [online(450), online(1700)]).status, "unchanged");
});


const report = (state) => ({ id: "1", attributes: { aggregate_state: state, title: "x" } });

test("resolved and operational reports count as closed", () => {
  assert.equal(reportIsOpen(undefined), false);
  assert.equal(reportIsOpen(report("resolved")), false);
  assert.equal(reportIsOpen(report("operational")), false);
  assert.equal(reportIsOpen(report("downtime")), true);
  assert.equal(reportIsOpen(report("degraded")), true);
});

function fakeClient(latest) {
  const client = new BetterStackClient({ token: "test" });
  const calls = [];
  client.latestAutomaticReport = async () => latest;
  client.createReport = async () => calls.push("create");
  client.updateReport = async () => calls.push("update");
  return { client, calls };
}

test("a healthy entry with a resolved report posts nothing", async () => {
  const { client, calls } = fakeClient(report("resolved"));
  assert.equal(await client.apply(service, { status: "resolved" }), "already-operational");
  assert.deepEqual(calls, []);
});

test("a new outage after a resolved report opens a new report", async () => {
  const { client, calls } = fakeClient(report("resolved"));
  assert.equal(await client.apply(service, { status: "downtime" }), "created-downtime");
  assert.deepEqual(calls, ["create"]);
});

test("recovery updates the open report", async () => {
  const { client, calls } = fakeClient(report("downtime"));
  assert.equal(await client.apply(service, { status: "resolved" }), "resolved");
  assert.deepEqual(calls, ["update"]);
});
