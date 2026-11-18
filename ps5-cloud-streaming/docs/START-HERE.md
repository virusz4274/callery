# Start here: first stream on the MacBook

> Historical setup: the user fully dropped cloud/remote rental on 2026-11-17. These steps are inactive. See [the current rental app brief](../README.md).

Updated 2026-11-15. Apple Silicon MacBook, Android phone, wired gigabit Ethernet, and 300 Mbps symmetric internet are available. macOS version and controller USB cable have not been confirmed.

**No fork, code, capture card, or streaming server is needed.** Remote Play means the physical PS5 runs the game and sends its picture/audio to the Mac; the controller attached to the Mac sends input back.

Use Sony's free **PS Remote Play** app first. This establishes a working reference before adding an unfamiliar open-source client. It is enough to answer the first question: can this console be played comfortably from another internet connection?

## If the streaming account owns no games

Console #1 already has a PSN-linked player account, labelled `PSN-01` here. Its email is deliberately omitted. It can play eligible digital purchases shared by a different account on that same console:

1. Choose **Add a User to this PS5 → Get Started**, then sign in with the game owner's existing PSN account as a separate saved user; the owner signs in personally. This does not require creating a new PSN account. Use this saved-user path for the sharing setup rather than One-Time Guest, whose screen warns that its data is deleted when finished. [Publisher guide reproducing the PS5 setup screen](https://fastcdn.hoyoverse.com/static-resource-v2/2023/09/28/e261a443aa64bd6a90c43bd1c08cb091_4949486053705798704.pdf).
2. While using that owner profile, enable **Settings → Users and Accounts → Other → Console Sharing and Offline Play**, then download an owned game.
3. Switch to `PSN-01` and verify the game launches locally.
4. Enable Remote Play for `PSN-01`, and sign into the Mac's official Remote Play app as `PSN-01`.

The owner account can share on only one PS5 at a time. Moving its sharing activation to console #1 affects the previously activated console; check that impact before changing it. [Sony Console Sharing](https://www.playstation.com/en-us/support/account/ps5-console-sharing-offline-play/).

The official Mac app requires PlayStation sign-in. Use `PSN-01` on both ends; the Mac does not need the purchasing account. Combining the documented sharing feature with Remote Play is the proposed arrangement, not yet a hardware-tested result. [Sony Mac setup](https://remoteplay.dl.playstation.net/remoteplay/lang/en/1100002.html).

The user is preparing the owner profile on **console #3**. Apply the same steps there using console #3's normal PSN-linked player account for Remote Play and the Mac. Do not assume the player account previously mentioned for console #1 is already present on console #3. Local playback was subsequently reported as very slow; the exact console/account and game-sharing result still need confirmation.

## 1. Prepare the PS5 and Mac

1. Turn on PS5 #1 with its screen attached. Complete its normal setup, sign into your own PlayStation account, and launch a game you can already play.
2. Connect the PS5 to the router using Ethernet. Put the MacBook on the same home network for the initial check.
3. On PS5, open **Settings → System → Remote Play** and turn on **Enable Remote Play** for your user.
4. Download the Mac version of **PS Remote Play** using [Sony's official Mac setup page](https://remoteplay.dl.playstation.net/remoteplay/lang/en/1100002.html). Follow the install instructions there. Sony currently lists Monterey, Ventura, Sonoma, Sequoia, and Tahoe; check your Mac's version in **Apple menu → About This Mac**.
5. Connect a DualSense to the Mac using a USB data cable. Bluetooth is also supported, but USB makes the first controller test straightforward.
6. Open PS Remote Play, sign into **the same account used on this PS5**, select **PS5**, and select PS5 #1 if more than one appears.

You should see and control the console on the Mac. Play for ten minutes and check picture, sound, camera movement, and buttons. Keep the PS5 on during this first check. The account, controller, and setup steps above follow [Sony's Mac instructions](https://remoteplay.dl.playstation.net/remoteplay/lang/en/1100002.html).

## 2. Test outside the home network

1. Close the Remote Play session, leaving the PS5 on and connected to home Ethernet.
2. On Android, turn off its home Wi-Fi and enable a mobile-data hotspot. This avoids accidentally testing through the same home internet.
3. Connect the MacBook to that hotspot. Disconnect any home Ethernet connection on the Mac.
4. Reopen Remote Play and connect to PS5 #1. Play for 20–30 minutes.

The Mac and PS5 can stay physically in the same room: using separate internet connections is what tests the off-site route. Afterwards, repeat from another home's broadband for a better customer-like test. Mobile streaming consumes the phone's data allowance. Sony notes that results depend on the mobile carrier and network. [Sony Remote Play overview](https://www.playstation.com/en-us/remote-play/).

If it fails, record the exact error text without account details, whether the local test worked, and whether the PS5 remained on. Do not jump to router forwarding or a rented VPS. The detailed [pilot](PILOT.md) has the diagnostic order.

### If the Mac app reports NAT Type 3

Type 3 indicates restrictive connectivity and may prevent Remote Play. It is not a confirmed failed stream or proof of CGNAT. The user confirms both the Mac and PS5 report Type 3 while on the same home network, and later reports very slow local playback. This does not establish NAT as the cause of poor playback.

There is no Windows-style private-network profile change in Sony's PS5 Remote Play setup. Check **Enable Remote Play** for the intended player account and use that same account in the Mac app. Keep the PS5 awake during diagnosis. [Sony setup](https://remoteplay.dl.playstation.net/remoteplay/lang/en/1100002.html).

On supported macOS versions, check **System Settings → Privacy & Security → Local Network** and enable **PS Remote Play** if listed, then quit/reopen that app. This is an app permission, not a change to the ISP's NAT. [Apple instructions](https://support.apple.com/en-gb/guide/mac-help/mchla4f49138/mac). Use the main home Wi-Fi for this check; router guest/client isolation can prevent local device communication even through the same internet connection.

First put the Mac on the PS5's home LAN and attempt connection. If discovery fails, use the PS5's **Settings → System → Remote Play → Pair/Link Device** code in the Mac app's manual-pair flow. Check the PS5's NAT separately under **Settings → Network → Connection Status → Test Internet Connection**. After the local baseline, retry with the Mac on a mobile-data hotspot or another broadband connection and record the result. [Sony troubleshooting](https://remoteplay.dl.playstation.net/remoteplay/lang/en/1100006.html).

### If the menu stops at 720p or local playback is slow

PS5 Remote Play supports automatically adjusted quality up to 1080p. Sony's 360p/540p/720p resolution selector is documented for PS4 excluding PS4 Pro; it is not evidence that a PS5 session is limited to 720p. The user's actual session resolution is unmeasured. [Sony quality note](https://www.sony.com/electronics/support/articles/SX365201), [PlayStation settings distinction](https://www.playstation.com/en-us/support/games/ps4-remote-play-connection-troubleshooting/).

For a controlled local check, verify the PS5 is actively using wired LAN, then connect the Mac to the same router by Ethernet if an adapter is available. Otherwise use 5 GHz Wi-Fi near the router. Pause downloads on the test PS5, connect DualSense by USB, and compare the same game/action for several minutes. Record whether the issue is input delay, video/audio interruption, or image quality. These are diagnostic comparisons, not a guaranteed fix. [Sony connection guidance](https://www.playstation.com/en-us/support/games/ps4-remote-play-connection-troubleshooting/).

If a direct LAN session is established, its media path does not depend on the 300 Mbps internet plan. Same-network placement alone has not verified that path. Neither NAT Type 3 nor a fast speed test explains the reported lag without more evidence. If the wired comparison is still poor, a same-LAN Android test and chiaki-ng comparison can narrow the problem.

## 3. Optional: compare the open-source client

Sony's app is sufficient for the first outside-network proof of concept. Comparing chiaki-ng is optional: do it to evaluate a specific controller, tuning, platform, or future customization need, not as a prerequisite for proving streaming works.

Install [chiaki-ng from its official release](https://github.com/chiaki-ng/chiaki-ng/releases/tag/v1.10.1) on this Mac if it runs **macOS 15 or later**. Apple Silicon is already confirmed. Pair it on the home network, set up its PSN connection, and repeat the hotspot test. Close the official client before starting another client. Detailed registration is in [PILOT.md](PILOT.md).

chiaki-ng is a desktop fork candidate later; using its existing binary today requires no fork. It adds Linux/Steam Deck support, configurable stream settings, broader controller mapping, and source we can modify. This does not promise lower latency or provide rental session management. Android/TV clients also exist, but the exact phone/TV model and app need their own tests. Do not start by building an APK. [chiaki-ng configuration](https://chiaki-ng.github.io/chiaki-ng/setup/configuration/), [controllers](https://chiaki-ng.github.io/chiaki-ng/setup/controlling/), [source](https://github.com/chiaki-ng/chiaki-ng).

## 4. After streaming works

Test Rest Mode wake, reconnects, and a longer session using the pilot. Report results in [PROGRESS.md](PROGRESS.md). A successful stream validates transport; customer isolation, expiring access, commercial permissions, and GTA VI compatibility remain separate. [FEASIBILITY.md](FEASIBILITY.md) records those constraints and the Gemini review.
