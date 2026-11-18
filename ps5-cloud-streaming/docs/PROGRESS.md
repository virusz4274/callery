# Progress and decisions

Updated 2026-11-17 (Asia/Kolkata).

**Scope decision — 2026-11-17:** the user fully dropped the PS5 cloud/remote-rental plan. All streaming milestones and suggested next tests below are historical and inactive. The current physical rental app brief is consolidated in [README.md](../README.md).

## Objective and scope

The active discussion is a simple internal tracker for physical equipment rentals: shared bookings, movable equipment across two locations, and payment records. Customer eligibility and rental conditions stay with the team in WhatsApp. The previous streaming pilot is abandoned. No rental app has been built or deployed.

## Historical streaming state at retirement

| Milestone | State | Evidence |
| --- | --- | --- |
| Read Gemini discussion | Complete | Full shared page read in browser; assessment in FEASIBILITY.md |
| Verify open-source candidate | Complete | chiaki-ng upstream and v1.10.1 release reviewed |
| Verify commercial constraints | Research complete; permissions unresolved | Sony India terms §24.9 and EULA §1.4 |
| Prepare test plan and repository layout | Complete | PILOT.md, REPOSITORIES.md, local ignore rules |
| Prepare first-time Mac setup | Complete | START-HERE.md; official Remote Play first, no fork |
| Local one-console stream | Slow Wi-Fi baseline; Ethernet retest pending | User switched PS5 from Wi-Fi to LAN; Mac remains on home Wi-Fi; no retest result yet |
| Outside-network stream | Not run | Needs a paired client and separate internet connection |
| Target TV stream | Not run | Exact TV/client unknown |
| Expiring access and reconnect revocation | Not demonstrated | Direct client credentials persist; design/test required |
| Three simultaneous consoles | Not run | Depends on the one-console result and rights/account plan |

## Known inputs

- Three PS5s in hand; initially purchased for physical rental. More hardware is uncertain.
- Latest physical rental setup (2026-11-17): three PS5s and one action camera, with more equipment possible later. Assets move between two physical locations as demand changes. This supersedes the earlier proposed three-site arrangement and any assumption of fixed stock per location. The team handles customer-area/rental conditions in WhatsApp; district rules are outside the app's scope.
- Speed matters: user wants useful evidence within hours, before GTA VI's announced November 19 release.
- Gemini discussion identifies CGNAT and intended PC/TV screens; lowest practical latency is preferred.
- User confirmed wired gigabit Ethernet and a 300 Mbps symmetric internet plan. Actual available throughput is not yet measured.
- User has an Apple Silicon MacBook and Android. Windows on the current machine requires a reboot. Prefer MacBook plus Android hotspot for the first outside test; macOS version and USB controller cable are pending.
- User is new to PS5/Remote Play and explicitly wants to use existing clients for testing. No fork is needed; first action is Sony's official Mac app, followed by chiaki-ng comparison.
- No extra host PC is required for the direct Remote Play baseline. A local gateway is relevant only if routed fallback is needed.
- This directory started empty and is inside the public Callery repository. No project clones, source builds, accounts, cloud resources, network rules, or console changes have been made in this task.

## Decisions — 2026-11-14

1. **Measure one console before a fork.** Begin with official Remote Play for comparison and chiaki-ng for the open-source test.
2. **Try PSN traversal first.** CGNAT is a constraint to test, not automatic evidence that a VPS is necessary.
3. **Use the same operator-controlled laptop locally and outside.** This avoids turning credential distribution into a prerequisite for testing transport.
4. **Start with an available game.** GTA VI cannot be performance-validated before it becomes playable; retest the actual game after release.
5. **Keep commercial permission separate.** No authorization for paid remote rental was established.
6. **Record every experiment.** Use the PILOT.md template and preserve exact app versions; no invented latency or success claims.
7. **Keep clones independent.** Place future clones under ignored repos/ and register upstream/version/licence without accidentally vendoring them into Callery.
8. **chiaki-ng comparison is optional.** Sony's app alone can establish the first transport pass. Evaluate chiaki-ng only for a concrete platform/controller/tuning need or later source customization; no latency advantage is assumed.

## Awaiting setup details

- MacBook macOS version and USB controller cable availability.
- Real available upload speed and ISP/router/NAT details.
- Whether the paired client can move outside, and availability of a separate broadband/mobile connection.
- Router admin access and a suitable always-on gateway if direct traversal fails.
- Exact TV OS/model if the TV is the first target; Android/Fire TV, Tizen, and webOS are different.
- Existing game ownership/profile arrangement for PS5-01; commercial permissions remain a separate question.

Initial setup questions were answered with the device options and wired/network capacity above. Follow-up confirmed Apple Silicon and first-time PS5 use; macOS/cable and router/gateway access remain unknown. These do not prevent beginning Sony's documented setup on supported hardware.

## Experiment log

The user now reports very slow local Remote Play playback. Connection is reported, but no stable/playable baseline or measured result is established. Append results from PILOT.md here, including failures and the next single change. Keep raw evidence and identifiers private; a documentation review is not a hardware pass.

### Local playback quality — 2026-11-15

- User asks whether Remote Play is limited to 720p and reports very slow local playback. The actual resolution, frame rate, delay, and connection route have not been measured.
- Sony documents automatic PS5 quality up to 1080p. The 360p/540p/720p selector is documented for PS4 excluding PS4 Pro and does not establish a PS5 cap. [Sony quality note](https://www.sony.com/electronics/support/articles/SX365201), [PlayStation settings distinction](https://www.playstation.com/en-us/support/games/ps4-remote-play-connection-troubleshooting/).
- Asked whether the symptom is delayed controls, stuttering/audio breaks, or blurry video; also requested the PS5's actual active wired connection, Mac Wi-Fi/Ethernet and band, and download activity.
- Follow-up: user confirms the slow baseline had the PS5 on Wi-Fi. They switched the PS5 to wired LAN and are about to retest; the Mac remains on Wi-Fi on the same network. No improvement is claimed yet. Wi-Fi band, download activity, and exact symptom remain unknown.
- Next controlled comparison: keep the Mac's location/connection and game unchanged, reconnect Remote Play, and compare a few minutes of the same actions with only the PS5 moved to Ethernet. If still poor, compare Mac Ethernet if available or 5 GHz near the router. NAT Type 3 is not established as the cause of local lag.
- If the wired baseline remains poor, compare Android on the same LAN or a released chiaki-ng client on the same Mac/game/network. This is now a concrete reason for a client comparison; no fork or guaranteed speed improvement follows.

### Mac Remote Play NAT observation — 2026-11-14

- User reports **NAT Type 3 in both the macOS PS Remote Play app and the PS5's connection test**. Both devices are on the same home network. Later update on November 15 reports very slow local playback; no exact error or performance measurement was provided.
- The readings describe restrictive connectivity but do not independently establish CGNAT or the cause of a failed stream. Sony warns Type 3 may prevent Remote Play. [Sony troubleshooting](https://remoteplay.dl.playstation.net/remoteplay/lang/en/1100006.html).
- User asks about a PS5 equivalent of Windows' private-network setting. Sony's setup requires per-user Remote Play enabled and matching PlayStation account; a Windows-style network profile change is not part of that setup. Check the Mac's Privacy & Security → Local Network permission for PS Remote Play if listed. [Sony setup](https://remoteplay.dl.playstation.net/remoteplay/lang/en/1100002.html), [Apple local-network permissions](https://support.apple.com/en-gb/guide/mac-help/mchla4f49138/mac).
- Next evidence needed: result of manual pairing on the LAN, exact error if unsuccessful, and whether the Mac is on the main Wi-Fi rather than an isolated guest network. Same internet connection does not by itself prove devices can communicate locally.
- Next diagnostic: establish same-LAN connection first, using the console's Remote Play pairing code if discovery fails; then retest with only the Mac moved to an outside connection. No router, firewall, forwarding, or shared-server changes were made. Do not infer that chiaki-ng alone would fix a NAT restriction.

## Streaming account clarification — 2026-11-14

- User reports console #1 has a PSN-linked account with no games. Record only the synthetic label `PSN-01`, not its sign-in email.
- Proposed private test: add a game-owning profile, enable that owner's Console Sharing on console #1, download an eligible purchase, and confirm `PSN-01` can launch it locally. Then enable Remote Play for `PSN-01` and use the same account in Sony's Mac app.
- Official Remote Play requires account sign-in; the Mac need not use the purchasing profile. Check the owner's existing one-PS5 sharing activation before moving it. Instructions added to START-HERE.md; no activation, login, or hardware test was performed here.
- Latest setup step: user is adding the game owner to console #3 and sees saved-user versus One-Time Guest options. Recommend **Add a User to this PS5 → Get Started → sign in with the existing owner account**, then use console #3's own player profile on the Mac. A guest profile is temporary; no categorical claim was established that guest mode can never stream. Login/sharing success remains unconfirmed.

## Physical rental and account planning — 2026-11-14

- The latest discussion focuses on physical console rental. The user reports three new PS5s/controllers and one separate, currently empty PSN account per console. A friend has a separate PS5 and a reported GTA VI key; its platform, redemption, and entitlement have not been independently verified. No email addresses or credentials are recorded here.
- Researched Sony's current sharing and account-protection guidance in [ACCOUNT-SHARING.md](ACCOUNT-SHARING.md). One purchasing account has one PS5 sharing/offline slot. The expected two-console arrangement uses the owner account online on the owner's PS5 and a separate player profile on the activated shared console; all three rental consoles do not receive independent shared access.
- Local login passcodes and disabling automatic login protect owner profiles; guest/player profiles alone do not lock other accounts. This does not establish a tamper-proof rental configuration.
- Follow-up: the user reached the Add User screen. Explained retained local users versus temporary one-time guests, including Sign In versus Quick Play. Recommended the Get Started path followed by existing-account sign-in for the proposed protected owner profile; guest logout is not treated as licence revocation. Added primary UI/documentation references to ACCOUNT-SHARING.md.
- Digital sharing support does not resolve commercial permissions. Sony India account-sharing and commercial-use restrictions remain relevant to physical rentals bundled with games as well as the earlier streaming proposal.
- These are researched constraints and proposed private checks. No settings were changed, no game was redeemed/downloaded, and simultaneous/offline play has not been measured. GTA VI-specific play remains a launch-day check.

## Additional owner account — 2026-11-15

Account follow-up, 2026-11-15: user reports another game-owning friend with no PS5 and asks about adding more owner accounts for physical rentals. Recorded the account-level one-PS5 sharing limit, expected multiple-owner sharing on the same PS5 (inferred from Sony's model, untested), and choosing/moving the designation when only one rental console goes out. The friend owning no console does not grant extra activations. No accounts, credentials, or console settings were accessed; commercial permission remains unresolved. See ACCOUNT-SHARING.md.

## Three fixed rental locations — 2026-11-15

- User clarified the actual plan: after setup, three owned PS5s are intended to stay at three different rental locations. The earlier one-console-at-a-time example is not the intended operating model. Deployment is a proposed target, not an established hardware result.
- Two existing purchasing accounts supply two account-specific sharing designations, which can cover two sites or combine libraries at one site. They do not supply shared customer-profile access to all games at all three sites. A third site needs its own valid game entitlements.
- Identical games available through separate player profiles at all three sites need independent entitlement coverage for each site. Separate purchases on the sites' operator accounts are a straightforward technical approach; another independently owning account may already supply a required entitlement. Commercial permissions remain separate.
- The friend's personal online play on a fourth PS5 does not add another shared designation for customer profiles. No credentials, activations, purchases, or console settings were changed here. ACCOUNT-SHARING.md records the corrected deployment model.

## Booking workflow assessment — 2026-11-17

- User reports having hosted LibreBooking and asks whether it is excessive for a small operation handled by two people. The deployment, version, configuration, booking volume, and customer booking flow have not been inspected.
- In the previously stated three-console, three-location plan, a shared resource calendar can help both operators coordinate availability. LibreBooking documents resource reservations, minimum/maximum durations, buffer times, and optional approval. These are researched capabilities, not verified settings in the user's deployment. [Official administration guide](https://librebooking.readthedocs.io/en/latest/ADMINISTRATION.html).
- Recommendation: since it is already hosted, try a minimal workflow with one resource per console, separate operator logins, and a shared booking calendar. Add booking restrictions or customer self-service only when the actual workflow needs them. Payment/deposit and return tracking need their own explicit process; no integration is assumed.
- For occasional bookings entered only by the two operators, a shared calendar and simple operational ledger may be sufficient. Keep LibreBooking if it reduces coordination work; simplify if maintaining it and entering duplicate records takes more effort than it saves. This is advice, not a user decision to migrate or an authorization to change the deployment.
- Booking software does not resolve the previously recorded Sony/publisher permission questions. No server, configuration, account, or console changes were made.

### Phone entry and mixed rental inventory — 2026-11-17

- User clarifies that they personally handle WhatsApp and most bookings. They considered Excel but find entering bookings on a phone difficult and want a simpler setup.
- User also reports an action camera available for rent. Any proposed tracker should support individual equipment items, including the three previously described PS5s and the camera, rather than assume all rentals are consoles. The camera model and rental rules are not yet specified.
- Earlier advice to start with Excel is superseded by this phone-entry preference. Proposed direction: a small internal rental app with availability, a short booking form, and payment/deposit and pickup/return status. WhatsApp remains the customer enquiry channel.
- User explicitly requested discussion before working on Excel. This remains a setup discussion: no workbook or rental app has been built or deployed, and no migration has been performed. A custom rental app is a recommendation under consideration, separate from the streaming pilot.
- Follow-up clarified daily, weekly, and monthly rentals; the area-dependent minimum durations are recorded below.

### Rental durations and service areas: business context only — 2026-11-17

- User reports two physical rental locations and service across five districts. This is the latest operating description and supersedes the earlier three-location plan.
- Rentals mainly use day, week, and month periods. One- or two-day rentals are allowed for nearby customers in the home areas. Longer-distance and other-district rentals require a minimum of one week.
- Follow-up correction from the user: the team already decides customer eligibility and rental conditions through WhatsApp. Customer district, local/outstation classification, service-area boundaries, and minimum-duration enforcement are not app responsibilities. The earlier proposal to collect these classifications and automatically impose a one-week minimum is discarded.
- Staff should enter the agreed booking dates and commercial details. No app-specific clarification of district boundaries is needed. Automatic pricing or a definition of a monthly package has not been requested.

### Shared movable inventory — 2026-11-17

- Confirmed current inventory: three PS5s and one action camera. Support adding more physical items and equipment types later.
- Stock is shared between two locations and can be moved to meet demand, including moving a PS5 to the other location for a week's booking. Do not model each location as owning a permanently fixed allocation.
- Proposed design: each physical item has a stable identifier; bookings attach to that item and its agreed date range. Availability must cover both locations and operators so moving an item preserves its bookings and does not create extra availability. Prevent overlapping reservations for the same physical item.
- Track the item's current location separately from the booking's collection/fulfilment location. A simple move action can update the item's location and retain a movement record. Existing booking locations should remain intact after later stock movements. Staff arrange the physical transfer.
- Minimum proposed interface: shared availability calendar, short booking form, and inventory view with a move action. Payment/deposit and return statuses remain part of the earlier proposed tracker, not implemented features. No district or rental-policy automation belongs in this scope.

### Payment records and advance bookings — 2026-11-17

- User requests the ability to attach payment evidence or mark payment received. Proposed simple workflow: record the amount received and optional payment method/date, with an optional screenshot or receipt attachment. A staff action confirms receipt; uploading a file alone does not confirm payment.
- Track rental amount, payments received, and remaining rental balance. Proposed payment labels: unpaid, partly paid, and paid. Keep any refundable security deposit separate from rental income/balance. No payment gateway or automatic bank verification has been requested.
- User confirms taking advance reservations: equipment that is currently rented out must remain bookable for other available future periods. Availability must check the requested dates against reservations for the same physical item, rather than reject it solely because it is out today.
- Keep reservation/rental status separate from payment status. An upcoming reservation can have an advance payment or outstanding balance independently of another customer's current rental of the item. Payment rules remain staff decisions; no mandatory-advance policy was supplied.
- Preserve the earlier shared-inventory rule across location moves. Editing or extending dates must also check existing reservations for the same item. Exact pickup/return time boundaries remain to be agreed before implementing availability checks.
- These are confirmed requirements and proposed behaviors only; no payment data or attachments were collected and no app was built or deployed.

## Retirement and project separation — 2026-11-17

- User explicitly states that the PS5 cloud-rental plan is fully dropped and asks whether to create a new project or remove old documents.
- Recommended organization: a standalone equipment-rental project outside the public Callery checkout, carrying only the current physical rental app brief. No new project, chat, or repository has been created.
- This workspace's documents are untracked in the parent repository; deletion would not be recoverable from its Git history. No files were deleted or moved. README.md now consolidates the current brief and labels earlier research historical; AGENTS.md no longer directs streaming work.
- The account-sharing document is retained as a separate historical business reference, with its three-fixed-location assumptions marked superseded. Research retention does not establish permissions or provide a requirement for the tracker.

## Digital library management clarification — 2026-11-17

- User reports the three console operator accounts have no games, the first external owner's account has a GTA VI entitlement, and the second friend's account does not own GTA VI. These are reported inputs, not verified transactions or hardware results. No real sign-in identifiers are recorded.
- User asks whether every game must be purchased on every operator account, or whether one account across consoles can serve demand when titles are not all used simultaneously. Reverified Sony's account overview, sharing rules, content-transfer restriction, personal-use terms, and disc-game requirements. Current review added to ACCOUNT-SHARING.md above the historical fixed-site material.
- Distinguished personal owner sign-in on another PS5 from one-PS5 shared access for separate player profiles. The sharing designation is account/library-wide; Sony does not document an automatic per-game licence pool across the three rental consoles. No guarantee about simultaneous different-game sessions using one purchasing account was established.
- Recommended independent libraries associated with stable console IDs, purchasing duplicate titles according to actual independent demand rather than buying every title three times immediately. Proposed recording title/edition, owner-account alias, access source, and verified playable console. Disc-based rotation is conditional on actual discs and working drives. These are operational suggestions, not additions to the rental app's agreed requirements.
- Cloud/remote rental remains retired. The latest movable equipment/two-location model is preserved. No credentials, purchases, account settings, console activations, app implementation, or rental deployments were changed; commercial permission remains unresolved.

## Third-party game-account offer — 2026-11-17

- User corrected the quoted price to **₹450 per month**, per account for one game. They subsequently confirmed the supplier provides passwords/login material and offers a range of games through account sharing. No seller listing, credentials, title availability, purchase, or playable access was inspected.
- Distinguished temporary third-party account access from a purchase on an operator account. A password alone does not establish separate-player-profile access through Console Sharing; the permitted technical method remains unknown. One supplied account does not create three PS5 sharing designations.
- Recorded conditional recurring-cost arithmetic and Sony's explicit account/credential-rental restriction (§24.6.6), separately from the commercial-use issue. No accusation about the seller's acquisition of the accounts is made. No supplier was contacted or paid; no account/console changes or rental-app requirements were introduced. See ACCOUNT-SHARING.md.

## Next action

The user requested a single portable document for a fresh project. Created [RENTAL-APP-PLAN.md](../RENTAL-APP-PLAN.md), containing confirmed scope, proposed workflows and defaults, data structure, build stages, acceptance checks, and a starter instruction. It stands alone and does not require historical research or earlier chats. No new project or app was created.

Copy that plan into a separate rental-management project when ready. Keep historical account research separate from implementation requirements. The streaming pilot has no next action because the user has abandoned it.
