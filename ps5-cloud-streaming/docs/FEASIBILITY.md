# Feasibility and Gemini review

> Historical research: the user fully dropped cloud/remote rental on 2026-11-17. Recommendations below are inactive and are not current verification of sources. See [the current rental app brief](../README.md).

Reviewed 2026-11-14 (Asia/Kolkata). Research findings below are not measurements of the user's consoles.

## Recommendation

Proceed with a private one-console technical proof of concept using released software. Choose chiaki-ng on a compatible computer for the open-source baseline, and Sony's official Remote Play app as a diagnostic comparison. Postpone custom clients, browser conversion, billing, and fleet orchestration until an outside-network session is enjoyable and repeatable.

Sony already supports off-site streaming from a physical console. This is distinct from PlayStation's hosted cloud-streaming service: the user's own PS5 runs the game. Remote Play also exposes the console home screen and menus. [Sony overview](https://www.playstation.com/en-us/remote-play/).

### Why consider chiaki-ng if Sony has an app?

Sony's app is sufficient for the initial MacBook/Android transport test. chiaki-ng is optional at this stage. Its practical reasons are Linux/Steam Deck support, configurable streaming/decoding, non-PlayStation controller mapping, and modifiable source for later integration. It is not automatically faster and does not supply expiring rental access or isolation. A custom rental client is a possible later engineering project; there is no reason to begin one just to prove a PS5 streams over the internet. [Configuration](https://chiaki-ng.github.io/chiaki-ng/setup/configuration/), [controllers](https://chiaki-ng.github.io/chiaki-ng/setup/controlling/), [source](https://github.com/chiaki-ng/chiaki-ng).

## What is verified

| Topic | Finding | Primary source |
| --- | --- | --- |
| Open-source implementation | chiaki-ng is a maintained client for the PS4/PS5 Remote Play protocol; no jailbreak is part of the proposed test. | [Upstream](https://github.com/chiaki-ng/chiaki-ng) |
| Release baseline | Latest stable observed: v1.10.1, November 3, 2026. Windows, Linux, and Apple Silicon macOS packages are offered. Vulkan 1.2+ is listed; Mac requires macOS 15+, and Linux packages list PipeWire prerequisites. | [Release requirements/downloads](https://github.com/chiaki-ng/chiaki-ng/releases/tag/v1.10.1) |
| Internet establishment | chiaki-ng uses PSN authentication and UDP hole punching, then a direct console-client connection. IPv4 only; registration is required, and some NAT combinations fail. | [Internet setup](https://chiaki-ng.github.io/chiaki-ng/setup/remoteconnection/) |
| TV candidate | Akichi exists specifically for Fire TV/Android TV. Its developer claims controller-mapping fixes and low-latency decoding. Those claims and current-firmware/internet compatibility still need our hardware test. | [Akichi upstream README](https://github.com/vargasvini/akichi) |
| Game sharing | A purchasing account can enable Console Sharing and Offline Play on one PS5 at a time. Do not budget one digital purchase as three independent seats. | [Sony sharing limits](https://www.playstation.com/en-us/support/account/ps5-console-sharing-offline-play/) |
| GTA VI timing | Official release date is November 19, 2026, five calendar days after this review. Today's pilot must use an already playable game. GTA VI Remote Play behavior remains untested. | [Rockstar announcement](https://www.rockstargames.com/newswire/article/ak3ak31a49a221/grand-theft-auto-vi-is-now-set-to-launch-november-19-2026) |

Capacity assumption: one independently controlled game session per PS5, so three consoles offer at most three such seats. This is a planning limit, not a measured multi-console result; separate Remote Play clients do not create separate game instances.

## Review of the supplied Gemini discussion

The complete shared discussion, **Building a Custom PlayStation Cloud Streamer**, was read in the browser. Original link: [Gemini share](https://share.gemini.google/35h4DbubJuip). Summary only; the full conversation and any future authentication data should not be copied into this public repository.

| Claim or proposal | Assessment and consequence |
| --- | --- |
| Native Remote Play first | Sensible baseline. Direct console streaming needs no capture card or media relay PC. |
| Guaranteed 20–45 ms, under 30 ms, or near-local response | Unsupported for this installation. Measure network, decoder, display, and input behavior; bitrate and codec do not guarantee latency. |
| Cloudflare Tunnel as the game transport | An ordinary public web tunnel is not a drop-in Remote Play endpoint. Cloudflare private-network/WARP products are a different architecture. Preserve the existing Callery tunnel. |
| Tailscale is effectively latency-free | Incorrect as a guarantee. Direct UDP and relayed connections behave differently; record the actual route and gameplay performance. |
| Three consoles necessarily need protocol port offsets or three public IPs | Incorrect for private routed addresses. Distinct console IPs separate identical destination ports. A shared public-IP forwarding design needs explicit mappings; it does not establish a need to fork the protocol. |
| UDP 987 is PS5 discovery/wake | Mixed console generations: upstream defines UDP 9302 for PS5 and UDP 987 for PS4. Do not copy the chat's combined firewall recipe. |
| A small port patch is sufficient | Unverified implementation estimate. Do not scope a fork from generated port lists or line counts. |
| Hide pairing keys and add a client timer | Insufficient access control. A client owner can retain credentials or modify software. Test server/network enforcement and reconnect revocation. |
| PSN login just retrieves an account ID | Incomplete. PSN internet mode also stores and refreshes authentication material. Pairing exports must be treated as credentials. |
| Two profiles and console restrictions create safe rental isolation | A possible local game-sharing arrangement, not a sandbox or commercial permission. Test profile switching, purchases, save visibility, and destructive settings explicitly. |
| Any smart TV can use an APK | False. Android/Google TV and Fire TV differ from Samsung Tizen and LG webOS. Verify the exact model, controller, codec, and app. |
| Pi Zero 2 W or capture-card pipeline should be built now | Adds a separate hardware/software experiment. Use the available computer first; no purchasing decision follows from speculative latency numbers. |

For the network corrections see [Tailscale connection types](https://tailscale.com/docs/reference/connection-types), [subnet routing](https://tailscale.com/docs/features/subnet-routers), [Cloudflare Tunnel protocols](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/protocols/), and [upstream discovery definitions](https://github.com/chiaki-ng/chiaki-ng/blob/main/lib/include/chiaki/discovery.h). Port-collision and retained-key conclusions are design reasoning, not upstream rental features.

## Commercial permission

The India PlayStation Terms of Service, version 12 (April 2026), §24.9 restrict charging for systems/services/products without IP-owner consent. §§8.3.4–8.3.5 restrict account sharing; §24.10 describes licensed advertised-feature use. The software EULA §1.4 provides a private, noncommercial licence, and §1.4(a) restricts rental and network availability without prior written SIE consent. [Terms](https://www.playstation.com/en-in/legal/terms-of-service/), [EULA](https://www.playstation.com/en-in/legal/software-eula/).

This is an explicit contractual obstacle for the proposed paid setup, not evidence that a launch is cleared. Applicable account region and publisher terms also need review. Hardware ownership, a separate empty profile, disc ownership, manual collection of payment, or an open-source client do not establish an exception. Seek the relevant permissions or a qualified assessment before accepting paid remote sessions. This research did not establish permission for either the future cloud offer or the existing physical-rental business.

## Later design questions

- **Access lifecycle:** authorization must expire at a boundary the operator controls. Stopping the client, putting the PS5 into Rest Mode, or denying one public IP does not by itself invalidate retained pairing material. Demonstrate expiry, refusal of reconnect, and successful admission of the next authorized session.
- **Route enforcement:** a gateway can gate only traffic that traverses it. Direct PSN connections, alternate routes, and previously issued credentials must be considered before claiming a gateway provides complete enforcement.
- **Console isolation:** a Remote Play connection controls the real console UI. Login/console restriction passcodes are useful controls to evaluate, not a proven game-only kiosk. Do not rely on hiding client buttons.
- **Saves and recovery:** identify whose saves are retained, who can see them, and how sessions recover after network/power failures. Do not wipe anyone's saves as test cleanup.
- **Bandwidth:** estimate total upload from configured bitrates plus headroom, then measure simultaneous traffic. For example, three 15 Mbps streams total 45 Mbps before overhead; 60–75 Mbps of stable available upload is a starting engineering budget, not a guarantee. At 15 Mbps, payload alone is about 6.75 GB/hour per stream; relay bandwidth may add a recurring cost.
- **Fork licensing:** chiaki-ng includes AGPLv3. Distribution and modified network use may entail corresponding-source obligations; inspect file headers, exceptions, and dependencies at the selected revision. Open-source permissions do not replace Sony/game permissions. [Upstream COPYING](https://github.com/chiaki-ng/chiaki-ng/blob/main/COPYING).

User reports wired gigabit Ethernet and 300 Mbps symmetric internet, and confirms an Apple Silicon MacBook plus Android availability. Actual available throughput, macOS version, CGNAT/NAT behavior, off-site route, and measured playability remain unknown. [START-HERE.md](START-HERE.md) gives the first-time setup; [PILOT.md](PILOT.md) covers the bounded experiment.
