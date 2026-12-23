# Remote desktop with TailRemote

**Plan for review.** Pulsar supports a separately installed [TailRemote](https://github.com/LewisOrton/tailremote) host and opens its browser viewer. Pulsar owns setup, machine policy, launch and diagnostics. TailRemote owns capture, encoding, WebRTC, touch input and keyboard handling. Use the official release and its CLI. Do not ship TailRemote code, binaries or viewer assets in Pulsar. Start with Apple Silicon macOS and an iPhone.

## What setup looks like

After the mesh step, offer this once on each supported host, including an already configured host.

> **Control this Mac from your phone?**
> Pulsar can install TailRemote separately. Anyone you allow can see your screen and use your logged-in apps.
>
> - **Off** (default)
> - **Only me** — choose my trusted devices
> - **Selected teammates** — choose people and devices on this machine

Explain the actual viewer's capabilities before confirmation, including any clipboard, file transfer and audio access. Do not imply an app or display selection limits the power of keyboard and pointer input. Recommend a separate OS account for shared workstations. Sharing an agent, room or project never grants desktop access. The owner selects the policy independently on every machine.

An explicit local owner choice is required. An unattended run, ordinary upgrade, `--yes`, or agent request cannot enable or widen access. Dry runs only show the proposed steps. Record a decline using [setup state](../../src/setup-kit/state.ts). Offer a way back through `pulsar setup --desktop` and **Settings → This machine → Remote desktop**. Widening access requires independent confirmation on the host. Settings can always request an immediate stop.

## Security check before implementation

The [macOS host](https://github.com/LewisOrton/tailremote/blob/f311154dcd8cf157be83704b0db40d532e72be77/macos/Sources/TailRemote/Server.swift) rejects framing and distinguishes local, Tailscale Serve and Direct Network requests. [TSAccess](https://github.com/LewisOrton/tailremote/blob/f311154dcd8cf157be83704b0db40d532e72be77/macos/Sources/TailRemote/TSAccess.swift) configures its own Serve route. WebRTC negotiates media separately. Opening a URL from Pulsar does not make Pulsar the gatekeeper. A saved link must obey the policy even when Pulsar's UI is closed.

**First milestone** — Test an exact signed release on two isolated hosts with an owner phone, another owner device and a teammate device. Record which controls the [CLI](https://github.com/LewisOrton/tailremote/blob/f311154dcd8cf157be83704b0db40d532e72be77/macos/Sources/TailRemote/CLI.swift) and host actually enforce. Test direct URL access, launch at login, alternate listeners, stopping established media, lock behavior and app updates. Use these results to select the supported configurations.

1. Prefer native host enforcement for named devices and sessions when available. Otherwise use verified tailnet policy for a **device-level** audience. Check the whole effective policy, including legacy ACLs, tags, shared devices and broad grants. [Tailscale grants add together](https://tailscale.com/docs/features/access-control/grants/grants-explained). A narrow allow rule cannot cancel existing access.
2. Have setup prepare the least-privilege machine-specific policy and positive and negative tests. With authorized administration, preview the exact diff, apply only the approved changes and verify the result. Never overwrite unrelated policy, grant broad UDP access or keep an admin credential. If an admin is needed, provide a reviewable change and automatically resume verification after approval. If verification is unavailable, stop before starting the host. A successful owner connection alone proves nothing about exclusivity.
3. A device allowlist cannot guarantee a fresh passkey on each direct visit. For per-session owner approval, view-only access, or fail-closed operation without network administration, require a supported TailRemote integration that validates a short-lived grant and ends active streams on revocation. If absent, request that interface upstream. Do not expose unsupported choices or substitute a hidden URL, iframe or proxy with an open bypass.
4. Treat policy drift as a security event. Test what happens while Pulsar is stopped. If the selected restriction cannot survive daemon failure, network changes or auto-start, leave that configuration unavailable. Do not offer team access until the actual host path enforces it. Require local owner approval per team session in the initial team release.

## Automated installation

Implement a resumable optional step in [setup](../../src/setup/index.ts), with platform adapters under src/setup and health checks in [doctor](../../src/setup/doctor.ts).

1. **Preflight.** Detect OS, CPU, existing TailRemote app, signature, version, listeners, configuration, Tailscale identity, HTTPS, Serve conflicts and approved devices. Reject public Funnel, Direct Network, unsupported identity sources and unverified audience settings. Never start an existing host to discover its configuration. Report existing exposure separately. Leave unmanaged installations untouched unless the owner explicitly adopts them.
2. **Install.** Fetch the matching upstream release from the [official releases](https://github.com/LewisOrton/tailremote/releases) into a private temporary directory. Verify the reviewed version, artifact hash, provenance and platform signer before execution. On macOS verify the mounted app's identity and notarization, then install and verify the final path. Clean temporary files on every exit. Use a compatibility manifest for supported versions. Never execute a remote install script.
3. **Configure.** Apply and verify access restrictions before any possible first launch. Use the supported CLI and keep Direct Network, public access, remote unlock and automatic startup disabled. Check whether defaults can be set before launch. If starting the host would expose it even briefly, block activation. Never disable unrelated Serve routes or loosen the firewall to fix a failed connection.
4. **OS consent.** Open the relevant Screen Recording and Accessibility panels and explain each permission. Let the owner grant access to TailRemote itself. Recheck actual state and resume after any required relaunch. Never treat a dismissed prompt as permission. Finish ordinary Pulsar setup even if desktop access remains pending.
5. **Verify.** Start the managed host, check its reported status and validated HTTPS address against this machine, verify the actual listener and policy, then guide the owner through the first phone connection. Report Ready only after the viewer shows a live frame, receives a harmless test click and disconnects. Preserve a distinct pending state when the phone is unavailable. Stop the managed host on failure. Record no access tokens, screen contents, keystrokes or raw CLI output.
6. **Maintain.** Track ownership, policy revision, compatible release and setup checkpoints. Make reruns idempotent. Doctor reports the failing prerequisite and repair action. Recheck policy and release integrity before restarts. Off, revocation and uninstall must stop managed sessions, prevent automatic restart and remove only Pulsar-owned changes. Confirm termination independently. Never label a still-running external host Off. Ask before removing an independently installed application.

## Mobile flow

- **Machines → [Mac] → Open desktop** works with zero agents. **Chat → More → Open desktop** goes to the machine running the agent across all harnesses. Resolve the trusted host through Pulsar's machine identity. Use the host's own HTTPS origin for authorization.
- Require fresh Prove Human for a Pulsar launch. Never accept an agent, terminal, forwarded chat permission or cached app proof as desktop approval. Keep desktop policy separate from the existing [shared-session admission](../../src/transport/http-middleware.ts). A desktop-only guest must gain no access to agents, files or terminals.
- Open the validated TailRemote viewer in a top-level browser context. Preserve the prior chat draft and scroll position. Test the home-screen app's return path. No credential in a URL, saved desktop preview, offline cache, or replay of input. Give distinct messages for offline, locked, missing permissions and blocked connections.
- Show the actual connection state and a host-side Stop control. End access on lock, user switch, grant expiry or revocation. Verify media and input stop independently of the viewer. Audit identity, machine, time, authorization decision and stop reason only. Disclose TailRemote's own privacy and logging behavior separately.

## Release sequence

| Stage | Required evidence |
| --- | --- |
| Host compatibility | Reproduce the supported and denied paths with the official binary. Test direct links while Pulsar is closed. Document any required upstream support. |
| Setup and rollback | Test fresh install, decline, dry run, unattended update, interrupted setup, inaccessible network policy, bad signature, existing install, port conflicts, permission denial and uninstall. No desktop exposure on an unsuccessful fresh setup. |
| Only me | Test Safari and the iPhone 13 mini home-screen app on Wi-Fi and cellular. Verify pointer, drag, keyboard, rotation, return to chat, lock and disconnect. A second device outside the approved set cannot access the saved URL. |
| Selected teammates | Verify two machines with different policies. Test independent approval, expired requests, removed team members, denied nodes, concurrent viewers, revoked live connections and a shared chat without desktop rights. |
| Other platforms | Test Windows and supported Linux hosts independently. Review automatic service startup and firewall changes in each installer before enabling the option. |

No custom streaming implementation is planned. If TailRemote lacks a required security control, deliver the integration for verified configurations and keep the unsupported paths disabled.
