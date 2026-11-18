# Repository register

> Historical register: the user fully dropped cloud/remote rental on 2026-11-17. Client and gateway candidates below are no longer planned work. See [the current rental app brief](../README.md).

Reviewed 2026-11-14. No repositories have been cloned or forked for this project yet. Downloaded upstream applications are sufficient for the first pilot.

## Candidates

| Project | Role | Current decision | Reference |
| --- | --- | --- | --- |
| chiaki-ng | Desktop Remote Play client and protocol core | First open-source test; v1.10.1 baseline. Likely desktop fork candidate after evidence. | [Canonical upstream](https://github.com/chiaki-ng/chiaki-ng), [release](https://github.com/chiaki-ng/chiaki-ng/releases/tag/v1.10.1) |
| Akichi | Android TV / Fire TV client | Evaluate only against the actual TV model. Do not assume desktop fixes or PSN traversal behavior carry across. | [Upstream](https://github.com/vargasvini/akichi) |
| pyremoteplay | Python Remote Play API/GUI/CLI | Later automation research; current-firmware compatibility not established here. | [Project documentation](https://pyremoteplay.readthedocs.io/en/latest/readme.html) |
| Tailscale | Private routed access through a local gateway | Conditional CGNAT fallback; use standard packages before considering any fork. | [Subnet router docs](https://tailscale.com/docs/features/subnet-routers) |

Sony PS Remote Play is the official comparison client, not an open-source fork candidate. Other clients named by Gemini, including PXPlay, are not assumed to provide forkable source.

The desktop chiaki-ng release's presence does not prove a maintained Android APK exists in that release. Select and verify each platform's actual package separately.

## Future checkout convention

Independent checkouts belong under `repos/<project>/`, ignored by the parent repository. Do not turn them into Git submodules or commit downloaded binaries by accident. This layout preserves independent histories and keeps the planning documents easy to find.

When choosing a project:

1. Read that checkout's AGENTS.md and build documentation; inspect runtime/compiler requirements and verify the user's installed executables before running commands.
2. Record an exact upstream commit and release tag before editing. A tag name alone is not an immutable provenance record.
3. Use `upstream` for the canonical project and `origin` for the user's fork if/when created. Use `codex/` for new work branches by default.
4. Record the actual licence and dependency exceptions at that commit. chiaki-ng's COPYING contains AGPLv3; a branded fork needs a source/notice distribution plan. [COPYING](https://github.com/chiaki-ng/chiaki-ng/blob/main/COPYING).
5. Keep a clean baseline test before modifications, then record the narrow reason for each patch and whether it can be contributed upstream.
6. Read deployment commands before running them. Source exploration does not require cloud provisioning, account sharing, or changing the shared Callery environment.

## Register entry template

```text
Project / local path:
Canonical upstream URL:
User fork URL (if any):
Release tag / full commit SHA:
Licence / relevant file headers / dependency exceptions:
Host toolchain requirements and verified versions:
Baseline hardware/app test result:
Purpose of fork / local branch:
Patch summary / checks run:
Source and notice delivery plan if distributing:
Open issues / next action:
```

Do not store credentials, full client configs, signing keys, pairing material, or token-bearing URLs in this register.
