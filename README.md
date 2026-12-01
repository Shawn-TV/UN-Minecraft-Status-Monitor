# UN Minecraft status monitor

This small external monitor keeps the four game entries on
`status.unmcserver.com` in one of three states. Java entries use the public
MinecraftStatus.com Java protocol API. Bedrock entries call NetherNet signaling
directly (see below), because Bedrock 26.60+ no longer answers RakNet pings:

- **Operational:** two consecutive protocol probes are online and below the
  configured latency threshold.
- **Degraded:** two consecutive probes are online but above the threshold.
- **Downtime:** two consecutive probes cannot obtain a valid Minecraft protocol
  response from the target.

The thresholds are calibrated to each probe rather than presented as
player-side ping:

| Entry | Probe | Threshold |
| --- | --- | ---: |
| Bedrock Beijing | `GET https://playbe.unmcserver.com:26666/v1/join` | 1500 ms |
| Bedrock Los Angeles | `GET https://la.playbe.unmcserver.com:26666/v1/join` | 1500 ms |
| Java Beijing | MinecraftStatus.com Java status handshake | 450 ms |
| Java Los Angeles | MinecraftStatus.com Java status handshake | 900 ms |

## Bedrock (NetherNet, since 2026-11-30)

Since Bedrock 26.60 the client first asks the server over HTTPS how to connect
(`GET /v1/join`, Mojang's NetherNet HTTP signaling), then plays over WebRTC/UDP.
Both Bedrock entries are served by the Los Angeles server's NGINX on TCP 26666:

- `playbe.unmcserver.com` forwards signaling to the Beijing BDS by IP (so JD
  Cloud's block on unregistered domains never sees the domain); game UDP then
  goes straight to Beijing.
- `la.playbe.unmcserver.com` forwards signaling the same way but rewrites the
  Beijing IP in the SDP answer to the Los Angeles IP; game UDP
  (49152-49200, the BDS `server-udp-ports` range) is relayed by NGINX stream.

The monitor requests `/v1/join` exactly as a player's client does. An entry is
online when that returns the server's JSON (`name`, `version`, `protocol`, …).
Latency is the request time after the TLS handshake, i.e. the round trip through
the entry to Beijing and back; it is normally about 500 ms from the US.
This checks signaling only — it cannot prove the game UDP path.

GitHub Actions runs the monitor every five minutes and takes two samples two
minutes apart. A Better Stack team-scoped Uptime API token is stored only as the
encrypted repository secret `BETTERSTACK_API_TOKEN`.

GitHub automatically disables schedules in an inactive public repository after
60 days. A small monthly keepalive workflow records one timestamp commit so the
monitor does not silently stop.

All eight Better Stack game checks are restricted to the Asia region. The four
public monitors confirm an outage after two minutes without sending email. Four
matching hidden monitors remain responsible for sending email only after an
entry has stayed unavailable for ten minutes.
