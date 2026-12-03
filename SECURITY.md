# Security Policy

## Supported Versions

Security fixes are applied to the latest minor release on `main`:

| Version | Supported |
| --- | --- |
| `0.18.x` | ✅ Supported |
| `< 0.18.0` | ❌ Please upgrade |

## Security & Privacy Architecture

`mp-headless-runtime` is designed for local developer workflows, CI pipelines, and air-gapped enterprise environments:

1. **Read-Only Artifact Execution**: Compiled Mini Program directories are never mutated on disk (`artifactBefore.sha256 === artifactAfter.sha256`).
2. **Zero-Plaintext Evidence Redaction**: Built-in redaction (`src/core/redaction.mjs`) automatically scrubs sensitive headers, URL query parameters, nested/truncated JSON payloads, WXML attributes, console logs, traces, CSV exports, HTML reports, `inspect` summaries, and MCP tool outputs (tokens, cookies, `openid`/`union_id`/`sessionId`, phone/card/ID numbers, and enterprise customer/operator IDs).
3. **Tamper-Evident Sealing**: Every run can be verified via `seal.json` SHA-256 checksums (`mp-headless gate`).
4. **Offline / Air-Gapped Operation**: Works with zero external telemetry or phone-home requests.

## Reporting a Vulnerability

If you discover a security vulnerability (such as a redaction bypass, sandbox escape, command injection, or seal integrity flaw):

1. **Do not open a public GitHub issue** with exploit details or sensitive data.
2. Please use GitHub's **Private Vulnerability Reporting** under the repository's **Security** tab (`Security → Advisories → Report a vulnerability`), or contact the maintainer directly via GitHub profile.
3. Include a minimal sanitized reproduction and the output of `npx mp-headless doctor`.

We aim to acknowledge reports within **48 hours** and release a patched version as quickly as possible.
