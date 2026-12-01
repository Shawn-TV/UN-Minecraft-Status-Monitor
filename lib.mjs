import https from "node:https";

const API_BASE = "https://uptime.betterstack.com/api/v2";
const USER_AGENT = "UN-Minecraft-Status-Monitor/1.1";

export const SERVICES = [
  {
    key: "be-beijing",
    name: "基岩创造服 · 北京直连入口",
    edition: "bedrock",
    transport: "nethernet",
    signalingUrl: "https://playbe.unmcserver.com:26666/v1/join",
    latencyThresholdMs: 1500,
    statusPageResourceId: "8996309",
  },
  {
    key: "be-los-angeles",
    name: "基岩创造服 · 洛杉矶中转入口",
    edition: "bedrock",
    transport: "nethernet",
    signalingUrl: "https://la.playbe.unmcserver.com:26666/v1/join",
    latencyThresholdMs: 1500,
    statusPageResourceId: "8996310",
  },
  {
    key: "je-beijing",
    name: "Java/互通生存服 · 北京直连入口",
    edition: "java",
    address: "playje.unmcserver.com",
    latencyThresholdMs: 450,
    statusPageResourceId: "8996317",
  },
  {
    key: "je-los-angeles",
    name: "Java/互通生存服 · 洛杉矶中转入口",
    edition: "java",
    address: "la.playje.unmcserver.com",
    latencyThresholdMs: 900,
    statusPageResourceId: "8996318",
  },
];

const TARGET_UNAVAILABLE_CODES = new Set([
  "connection_refused",
  "timeout",
  "closed_without_status",
  "connection_reset",
  "dns_unresolved",
  "invalid_frame",
  "invalid_payload",
  "signaling_http_error",
  "tls_error",
]);

export function minecraftStatusUrl(service) {
  return `https://minecraftstatus.com/api/status/${service.edition}/${encodeURIComponent(service.address)}`;
}

export async function probeMinecraftStatus(service, fetchImpl = fetch) {
  const response = await fetchImpl(minecraftStatusUrl(service), {
    headers: {
      accept: "application/json",
      "user-agent": USER_AGENT,
    },
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    return {
      verdict: "unknown",
      evidenceCode: response.status === 429 ? "rate_limited" : "probe_http_error",
      latency: null,
      httpStatus: response.status,
    };
  }

  const body = await response.json();
  return {
    verdict: body.verdict,
    evidenceCode: body.evidenceCode,
    latency: Number.isFinite(body.latency) ? body.latency : null,
    observedAt: body.observedAt,
    validUntil: body.validUntil,
  };
}

// Bedrock 26.60+ only speaks NetherNet. The client first calls GET /v1/join
// over HTTPS (signaling) to read the server's name, version and player count.
// That is exactly what a player's client does, so the monitor does the same.
export function signalingErrorCode(error) {
  const code = String(error?.code || "");
  if (code === "ECONNREFUSED") return "connection_refused";
  if (code === "ETIMEDOUT" || code === "ESOCKETTIMEDOUT") return "timeout";
  if (code === "ECONNRESET" || code === "EPIPE") return "connection_reset";
  if (code === "ENOTFOUND") return "dns_unresolved";
  if (/^(ERR_TLS|ERR_SSL|CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|EPROTO)/.test(code)) return "tls_error";
  return "probe_request_failed";
}

export function probeNetherNet(service, { request = https.request, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (sample) => {
      if (settled) return;
      settled = true;
      resolve({ method: "nethernet-signaling", observedAt: new Date().toISOString(), ...sample });
    };
    const failure = (error) => {
      const evidenceCode = signalingErrorCode(error);
      finish({
        verdict: TARGET_UNAVAILABLE_CODES.has(evidenceCode) ? "offline" : "unknown",
        evidenceCode,
        latency: null,
        error: error?.message,
      });
    };

    const startedAt = performance.now();
    let connectedAt = null;
    const req = request(
      service.signalingUrl,
      {
        method: "GET",
        headers: { accept: "application/json", "user-agent": USER_AGENT },
        agent: false,
        timeout: timeoutMs,
      },
      (res) => {
        const firstByteAt = performance.now();
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
          if (body.length > 65_536) req.destroy(new Error("signaling response too large"));
        });
        res.on("error", failure);
        res.on("end", () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            finish({
              verdict: "offline",
              evidenceCode: "signaling_http_error",
              httpStatus: res.statusCode,
              latency: null,
            });
            return;
          }
          let info;
          try {
            info = JSON.parse(body);
          } catch {
            finish({ verdict: "offline", evidenceCode: "invalid_payload", latency: null });
            return;
          }
          if (typeof info?.version !== "string" || !Number.isFinite(info?.protocol)) {
            finish({ verdict: "offline", evidenceCode: "invalid_payload", latency: null });
            return;
          }
          finish({
            verdict: "online",
            evidenceCode: "status_response",
            // Request time after the TLS handshake: the path through the
            // signaling entry to the Beijing server and back.
            latency: Math.round(firstByteAt - (connectedAt ?? startedAt)),
            server: {
              name: info.name,
              version: info.version,
              protocol: info.protocol,
              players: info.players,
              maxPlayers: info.maxPlayers,
            },
          });
        });
      },
    );
    req.on("socket", (socket) => {
      socket.once("secureConnect", () => {
        connectedAt = performance.now();
      });
      socket.once("connect", () => {
        if (connectedAt === null && !socket.encrypted) connectedAt = performance.now();
      });
    });
    req.on("timeout", () => {
      req.destroy(Object.assign(new Error("signaling request timed out"), { code: "ETIMEDOUT" }));
    });
    req.on("error", failure);
    req.end();
  });
}

export async function probe(service, options = {}) {
  if (service.transport === "nethernet") return probeNetherNet(service, options);
  return probeMinecraftStatus(service, options.fetchImpl);
}

function sampleState(sample, threshold) {
  if (
    sample?.verdict === "online" &&
    sample?.evidenceCode === "status_response" &&
    Number.isFinite(sample?.latency)
  ) {
    return sample.latency > threshold ? "degraded" : "operational";
  }

  if (TARGET_UNAVAILABLE_CODES.has(sample?.evidenceCode)) {
    return "downtime";
  }

  return "unknown";
}

export function classifySamples(service, samples) {
  if (!Array.isArray(samples) || samples.length < 2) {
    return { status: "unchanged", reason: "至少需要两个样本" };
  }

  const states = samples.map((sample) => sampleState(sample, service.latencyThresholdMs));
  const latencies = samples.map((sample) => sample?.latency).filter(Number.isFinite);

  if (states.every((state) => state === "downtime")) {
    return {
      status: "downtime",
      reason: "连续两次未能取得有效的 Minecraft 协议响应",
      latencies,
    };
  }

  if (states.every((state) => state === "degraded")) {
    return {
      status: "degraded",
      reason: `连续两次握手延迟超过 ${service.latencyThresholdMs} ms`,
      latencies,
    };
  }

  if (states.every((state) => state === "operational")) {
    return {
      status: "resolved",
      reason: `连续两次握手延迟不高于 ${service.latencyThresholdMs} ms`,
      latencies,
    };
  }

  return {
    status: "unchanged",
    reason: `样本不一致或探针自身状态不确定（${states.join(" / ")}）`,
    latencies,
  };
}

function reportState(report) {
  return String(report?.attributes?.aggregate_state || "").toLowerCase();
}

// Better Stack reports a closed status report as "resolved" (not
// "operational"). Treat both as "nothing open", otherwise every run posts
// another "back to normal" update and a new outage re-opens an old report.
export function reportIsOpen(report) {
  if (!report) return false;
  return !["operational", "resolved", ""].includes(reportState(report));
}

function reportTitle(service) {
  return `[自动监控] ${service.name}`;
}

function statusMessage(service, result) {
  const latencyText = result.latencies?.length
    ? `样本：${result.latencies.join(" ms、")} ms。`
    : "";

  if (result.status === "degraded") {
    return `Minecraft 协议仍可连接，但握手延迟持续偏高。阈值：${service.latencyThresholdMs} ms；${latencyText}`;
  }
  if (result.status === "downtime") {
    return "连续两次外部 Minecraft 协议探测均未获得有效响应，入口暂时不可用。";
  }
  return `连接状态与握手延迟已经恢复正常。${latencyText}`;
}

export class BetterStackClient {
  constructor({ token, statusPageId = "260427", fetchImpl = fetch }) {
    if (!token) throw new Error("BETTERSTACK_API_TOKEN is required");
    this.token = token;
    this.statusPageId = statusPageId;
    this.fetchImpl = fetchImpl;
  }

  async request(path, options = {}) {
    const response = await this.fetchImpl(`${API_BASE}${path}`, {
      ...options,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${this.token}`,
        ...(options.body ? { "content-type": "application/json" } : {}),
        ...options.headers,
      },
    });

    const text = await response.text();
    const body = text ? JSON.parse(text) : null;
    if (!response.ok) {
      throw new Error(`Better Stack API ${response.status}: ${text.slice(0, 500)}`);
    }
    return body;
  }

  async latestAutomaticReport(service) {
    const response = await this.request(
      `/status-pages/${this.statusPageId}/status-reports?per_page=100`,
    );
    const title = reportTitle(service);
    return (response.data || [])
      .filter((report) => report?.attributes?.title === title)
      .sort(
        (a, b) =>
          new Date(b.attributes.starts_at || 0).getTime() -
          new Date(a.attributes.starts_at || 0).getTime(),
      )[0];
  }

  async createReport(service, result) {
    return this.request(`/status-pages/${this.statusPageId}/status-reports`, {
      method: "POST",
      body: JSON.stringify({
        title: reportTitle(service),
        message: statusMessage(service, result),
        report_type: "manual",
        notify_subscribers: false,
        affected_resources: [
          {
            status_page_resource_id: service.statusPageResourceId,
            status: result.status,
          },
        ],
      }),
    });
  }

  async updateReport(report, service, result) {
    return this.request(
      `/status-pages/${this.statusPageId}/status-reports/${report.id}/status-updates`,
      {
        method: "POST",
        body: JSON.stringify({
          message: statusMessage(service, result),
          notify_subscribers: false,
          affected_resources: [
            {
              status_page_resource_id: service.statusPageResourceId,
              status: result.status,
            },
          ],
        }),
      },
    );
  }

  async apply(service, result) {
    if (result.status === "unchanged") return "skipped";

    const report = await this.latestAutomaticReport(service);
    const current = reportState(report);

    if (result.status === "resolved") {
      if (!reportIsOpen(report)) return "already-operational";
      await this.updateReport(report, service, result);
      return "resolved";
    }

    if (!reportIsOpen(report)) {
      await this.createReport(service, result);
      return `created-${result.status}`;
    }

    if (current === result.status) return `already-${result.status}`;

    await this.updateReport(report, service, result);
    return `updated-${result.status}`;
  }
}

