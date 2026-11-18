# One-PS5 off-site pilot

> Historical plan: the user fully dropped cloud/remote rental on 2026-11-17. This pilot is inactive. See [the current rental app brief](../README.md).

Status: prepared, not executed. Target: an initial answer in roughly 2–3 hours after hardware/access are ready; downloads and firmware updates can extend this. This is a private operator-controlled experiment, not a paid-customer trial.

First time using a PS5 or Remote Play? Begin with [START-HERE.md](START-HERE.md) on the MacBook, then return here for measurements and recovery tests. No fork is needed.

## Bring these

- PS5 #1 with an already playable game, HDMI screen for setup, and Ethernet to the router.
- A compatible laptop/computer, ideally movable from the PS5 LAN to an outside connection. Pair a DualSense to that computer by USB for the baseline.
- A genuinely different internet connection: a phone hotspot with home Wi-Fi disabled, then preferably another home's broadband. Know the mobile data allowance.
- Someone physically near the PS5 for initial setup/recovery. Remote wake from Rest Mode is different from recovering a fully powered-off console.

Confirmed in chat: wired gigabit Ethernet is available and the internet plan is 300 Mbps upload/download. MacBook and Android devices are available; using Windows on the current machine requires a reboot. Prefer the movable MacBook, subject to chip/macOS compatibility, and use Android as its outside-network hotspot. Leave unrelated work on the current machine running.

Reported context from the Gemini conversation: home connection is under CGNAT; intended customer screens are PCs and TVs. Apple Silicon is confirmed. Router, macOS version, controller cable, measured throughput, and TV model still need confirmation. The same paired laptop is the fastest first test; an APK on a different TV is a separate compatibility experiment.

For chiaki-ng v1.10.1, the Mac must be Apple Silicon with macOS 15 or later. If it does not qualify, use Sony's supported Mac or Android client for the basic transport check, then choose a compatible device for the open-source comparison. Do not reboot into Windows solely to begin the first test. [chiaki-ng requirements](https://github.com/chiaki-ng/chiaki-ng/releases/tag/v1.10.1).

## 0. Record the baseline — 10 minutes

Assign only a synthetic label (`PS5-01`). In the result template record console firmware, game, client OS/GPU, controller, wired/Wi-Fi, and approximate available upload/download. Keep account IDs, serial numbers, public IPs, and exports private.

Confirm the console is using wired LAN, pause unrelated game downloads for the experiment if the operator permits, and note other traffic. A speed test is a capacity clue; it does not measure end-to-end game latency. Sony states 5 Mbps minimum and recommends 15 Mbps for a better experience. [Sony requirements](https://remoteplay.dl.playstation.net/remoteplay/lang/en/1100003.html).

## 1. Prepare one console — 15–30 minutes plus updates

Use the operator's own account and device for this first transport check. Do not distribute the purchasing account's login or a copied client profile to another person.

1. Check system software is current and launch the test game locally.
2. Enable `Settings → System → Remote Play → Enable Remote Play`.
3. For the later wake test, enable `Stay Connected to the Internet` and `Enable Turning on PS5 from Network` under `System → Power Saving → Features Available in Rest Mode`.
4. Keep the console on for the initial connection. Verify ventilation and preserve existing profiles, sharing settings, and saves.

Reference: [upstream console configuration](https://chiaki-ng.github.io/chiaki-ng/setup/configuration/).

## 2. Establish local control — 20–30 minutes

First verify the official [PS Remote Play client](https://www.playstation.com/en-us/remote-play/) on supported hardware using the operator's account. Confirm picture, audio, menu navigation, and game controls. Disconnect it before testing another client.

Install **chiaki-ng v1.10.1** from its [official release](https://github.com/chiaki-ng/chiaki-ng/releases/tag/v1.10.1), subject to the listed GPU/OS requirements. Do not use unrelated download sites. On Linux, prefer the documented package method after checking host compatibility; do not change the toolchain for a source build today.

Register on the PS5 LAN. Current upstream supports PSN-assisted automatic registration or manual registration with the account ID and the console's `Remote Play → Link Device` code. If discovery fails, use its manual-IP registration flow. Keep login and OAuth redirect handling inside the app's documented Sony login flow; do not paste redirects, tokens, or exports into chat or Markdown. [Registration guide](https://chiaki-ng.github.io/chiaki-ng/setup/configuration/).

Run 10 minutes locally. Start with 720p/60, SDR, a working hardware decoder, and approximately 8–10 Mbps if configurable. These are proposed conservative starting settings, not an upstream performance promise. Keep audio buffers at defaults. Try HEVC when hardware decoding is confirmed; compare H.264 if decode support or latency is poor. Change one setting at a time.

Check sticks, triggers, Options, touchpad/PS equivalents, audio, and release of held buttons. USB DualSense provides the clearest baseline for native features. [Controller reference](https://chiaki-ng.github.io/chiaki-ng/setup/controlling/).

## 3. Leave the LAN — 15–30 minutes

Move the same registered client to a phone hotspot or outside broadband. Disconnect its home Ethernet/Wi-Fi path. A different SSID on the same home router is not an off-site test.

In chiaki-ng use `Settings → Config → Login to PSN` if not already completed, then select the console's **Remote Connection via PSN** tile. That tile may be absent while the console is locally discoverable. PSN helps establish a direct connection; it does not guarantee traversal of every CGNAT combination. [Remote connection guide](https://chiaki-ng.github.io/chiaki-ng/setup/remoteconnection/).

Record attempts, time to first frame, and the redacted error category. Try up to about five consistent attempts before diagnosing the route. If chiaki-ng fails, try Sony's official app from the same client network where supported. This narrows diagnosis; different clients can encounter different NAT behavior, so Sony succeeding does not prove a chiaki-ng software bug.

## 4. Play and measure — 45–60 minutes

Play an existing game with camera movement, aiming/driving, and fast button changes. Spend at least 30 continuous minutes on the first working outside connection. Then try 1080p/60 at approximately 12–15 Mbps if the baseline is stable and available upload leaves headroom. These are trial profiles; increase only after observing results.

Record freezes, audio breaks, disconnects, stuck inputs, stream statistics when exposed, and the tester's comfort rating. Test a second outside ISP if available; hotspot success alone does not establish performance on target customers' broadband.

For an approximate input-to-image measurement, film the controller press and remote display together at high frame rate across ten repeatable actions. Convert frame count to milliseconds and label it an estimate, including camera frame interval and game/display effects. Network ping and decode-time overlays alone are not total input-to-image latency.

## 5. Recovery and stopping access — 20 minutes

1. Close/reopen the stream three times and record reconnection behavior.
2. Test remote wake from Rest Mode three times with an operator nearby.
3. Briefly interrupt only the test client's network and check recovery and held-button release.
4. End the session from the operator side; attempt reconnect from the old authorized client.
5. Record whether the next session can start. Do not call an old client revoked just because its first stream closed. Any console-side deregistration/Remote Play disable experiment must be documented and checked for its effect on other paired devices.

Do not interrupt a console's power with a smart plug to end a rental. Use the console's normal power controls and preserve saves.

## If direct PSN connection fails

Time-box diagnosis to 30–45 minutes before choosing another route.

| Observation | Next step |
| --- | --- |
| Local streaming fails | Fix registration, game/controller, or decode behavior first. A cloud relay cannot fix the local baseline. |
| Official app works outside; chiaki-ng fails | Record exact versions and redacted error. Investigate upstream behavior or use the official client to finish the basic transport check. |
| Both fail outside | Inspect NAT type, outbound UDP restrictions, and the second client network. Home port forwarding alone cannot remove ISP CGNAT. |
| A supported local gateway is available | Consider Tailscale subnet routing to **only PS5-01's private address (`/32`)**, with explicit access rules for the test client. The PS5 itself cannot run Tailscale. Add the console by private IP; do not depend on LAN broadcast discovery. Keep default subnet SNAT for the pilot so return routing does not require changes on the PS5. |
| Overlay works | Record whether the connection is direct or relayed using Tailscale status/ping diagnostics. Measure the routed stream; a relay may be too slow. Test wake separately. |
| Overlay unusable | Compare ISP-provided public IPv4 or a nearby WireGuard relay as a subsequent experiment. Confirm routing, return path, access controls, cost, and actual RTT first. |

Do not apply Gemini's broad forwarding/firewall examples to the shared host. An overlay needs a suitable gateway, route approval/client route acceptance, and a reviewed policy; default network access may be broader than intended. Exact commands depend on the real OS, LAN, and current network settings. Do not advertise the entire home LAN or alter Callery's Cloudflare Tunnel for this experiment. [Tailscale subnet routing](https://tailscale.com/docs/features/subnet-routers), [connection types](https://tailscale.com/docs/reference/connection-types).

## Decision after the first run

These are proposed acceptance targets, not Sony guarantees.

| Area | Initial technical pass target |
| --- | --- |
| Gameplay | 30 continuous minutes outside the LAN, no disconnect, no stuck controls, and acceptable audio/picture to the tester |
| Responsiveness | Tester accepts camera/aim/driving response; if measured, provisional median input-to-image ≤120 ms with method recorded |
| Repeatability | Three successful reconnects; rest wake separately recorded as pass/fail |
| Target client | Exact intended PC/TV model passes its own test before promising support |
| Rental control | Previous client cannot regain access after expiry/revocation; this is a separate requirement and currently unproven |

A transport pass justifies the next engineering experiment. Paid rollout also requires commercial rights, isolation, session control, and recovery decisions. Once these are addressed, test all three PS5s simultaneously before promising three seats.

## Copy into PROGRESS.md after each test

Use synthetic labels. Raw logs, recordings, credentials, and exact network identifiers stay private.

```text
Run ID / date (IST):
Console label / firmware / game:
Client model / OS / app version / GPU decoder:
Controller / USB or Bluetooth:
PS5 Ethernet? / client network type:
Approximate host upload / remote download:
Route: LAN / direct PSN / overlay-direct / overlay-relay / other
Resolution / FPS / codec / configured bitrate:
Connect attempts / time to first frame:
Gameplay duration / freezes / disconnects / audio / stuck inputs:
Responsiveness rating / measurement method and samples if any:
Reconnect / rest-wake / interrupted-network results:
Operator stop action / old-client reconnect result:
Verdict / next single change:
```
