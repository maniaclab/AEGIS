# FTS MCP

Lets an assistant investigate ATLAS file transfers in [FTS](https://fts.web.cern.ch): find
jobs and their files, read failure reasons and retries, summarize why a link or storage is
failing, look at link and storage configuration, bans, and transfer history from MONIT.
It is **read-only**: nothing can be submitted, cancelled or changed.

This is not a server of our own. It is a login front for the central
[fts-mcp](https://gitlab.cern.ch/fts/fts-mcp) service that the FTS team runs at
`https://fts4-mcp.cern.ch`. That service only accepts grid certificates. This proxy lets you
use the same CERN login (or AF API key) as the other AF MCPs instead.

All callers share one identity, the AF robot certificate registered with the FTS team, so
results reflect what that DN may see in FTS, not you personally.

| | |
| --- | --- |
| Endpoint | `https://fts.af.atlas-ml.org/mcp` (Streamable HTTP) |
| Auth | CERN login via OAuth (client ID `af-mcp`, scope `fts-mcp`), or an AF MCP API key |

## Tools

The tool list comes from the upstream service and changes when the FTS team updates it. In
fts-mcp 0.10:

| Area | Tools |
| --- | --- |
| Identity and servers | `whoami`, `server_info`, `list_instances`, `submit_schema` |
| Jobs and files | `list_jobs` (needs a filter), `get_job`, `get_jobs_bulk` (up to 32), `get_job_field`, `get_job_files`, `get_file_retries`, `list_files_active` |
| Failures | `summarize_failures` (failed files grouped by error pattern, link and storage), `reproduce_transfer` (curl commands that repeat what FTS did; nothing is run) |
| Configuration and bans | `get_storage_config`, `get_link_config`, `get_shares`, `get_global_config`, `list_fts_hosts`, `list_banned_storage`, `check_my_ban` |
| History (MONIT) | `transfer_stats`, `state_changes`, `failure_breakdown`, `tape_operations` |

It also offers prompts for whole investigations: `investigate_storage`,
`investigate_tape_staging`, `investigate_link` and `failures_overview`.

The service queries the FTS4 instances `pilot`, `preprod`, `atlas`, `cms` and `lhcb`. Name
the instance in a question when it matters ("on fts4-atlas, …").

Answers about how to delegate a proxy (`voms-proxy-init`, `fts-rest-delegate`) do not apply to
you: this deployment delegates for you. If you see one, tell the AF MCP maintainers.

## Connect

See [the shared connection guide](../README.md#connecting-a-client) for details and
troubleshooting.

### Claude Code

```bash
claude mcp add --transport http --scope user --client-id af-mcp --callback-port 8977 fts https://fts.af.atlas-ml.org/mcp
```

Leave the client secret empty, then `/mcp` → **fts** → **Authenticate**.

### Claude Desktop and claude.ai

**Settings → Connectors → Add custom connector**, URL `https://fts.af.atlas-ml.org/mcp`,
**Advanced settings → OAuth Client ID** `af-mcp`, secret empty, then **Connect**.

### ChatGPT

With Developer mode on, create a **New Plugin** with server URL
`https://fts.af.atlas-ml.org/mcp` and authentication **OAuth**. Under **Advanced OAuth settings**:
registration method **User-Defined OAuth Client**, client ID `af-mcp`, secret empty, token
endpoint auth method **`none`**, scope `fts-mcp`. Details in the
[connection guide](../README.md#chatgpt-web-and-desktop-app).

### VS Code

In `.vscode/mcp.json` or your user configuration; enter client ID `af-mcp` when asked:

```json
{
  "servers": {
    "fts": { "type": "http", "url": "https://fts.af.atlas-ml.org/mcp" }
  }
}
```

### OpenClaw

With the API key in `~/.openclaw/.env` as `AF_MCP_API_KEY`:

```bash
openclaw mcp set fts '{"url":"https://fts.af.atlas-ml.org/mcp","transport":"streamable-http","headers":{"Authorization":"Bearer ${AF_MCP_API_KEY}"}}'
openclaw mcp probe fts
```

## Limits

The central service limits each DN, and here every caller is the same DN, so all AF users
share the limits: 120 MCP messages a minute, and on each FTS instance 30 FTS requests a minute,
one at a time. Heavy use by one agent slows everyone down. Ask narrow questions (a job ID, a
storage, a short time window) rather than broad listings.

## How it works

```text
client ──OAuth/API key──▶ fts-auth-proxy ──TLS, robot grid proxy──▶ fts4-mcp.cern.ch ──delegated proxy──▶ FTS
                                         fts-delegate ──PUT /delegation/<id>/credential──▶ fts4-mcp.cern.ch
```

The pod runs two containers, from two images built from this directory:

| Container | Image | Role |
| --- | --- | --- |
| `fts-auth-proxy` | `mcp-server-fts`, this directory | Public port 8000. Checks credentials with the same middleware as the other AF MCPs, serves the OAuth metadata, and forwards `/mcp` to `https://fts4-mcp.cern.ch/mcp` over TLS, presenting the robot's grid proxy as its client certificate |
| `fts-delegate` | `fts-mcp-delegate`, from [delegate/](delegate) | Keeps the robot's proxy delegated to the service, which queries FTS with it |

The central service works in two steps. Apache checks the client certificate's DN against a
gridmap of registered users. fts-mcp then queries FTS with a proxy that DN delegated to it,
for at most 24 hours. [delegate/delegate_loop.py](delegate/delegate_loop.py) checks the
delegation every 30 minutes. A delegation cannot outlive the proxy it is made from, so it
delegates again only when there is none, or when that would move its end at least an hour
later (up to 24 hours ahead): in practice, soon after the cronjob renews the proxy. It uses fts-mcp's own `--delegate` code (release pinned in the
[Dockerfile](delegate/Dockerfile)). The robot's private key never leaves the pod: the service
creates a key, and the sidecar signs a proxy for it.

The grid proxy itself (`x509-proxy` secret, ATLAS VOMS) is renewed every 6 hours by the
`x509-secrets` cronjob ([x509.yaml](../../deploy/base/x509.yaml)). The proxy reloads it when
the file changes, and the next delegation is made from it.

What the auth proxy does to each request:

- It removes the caller's `Authorization`, `Cookie`, `Origin`, `X-Forwarded-*` and any
  `X-FTS-MCP-*` header, and sets `Host` to the upstream. `Mcp-Session-Id` and SSE streams pass
  through.
- A `401` from CERN means the robot credential was refused. The proxy returns `502` and logs an
  error, rather than make the client start OAuth again. Upstream `WWW-Authenticate` headers are
  dropped.
- It logs one line per forwarded call with the caller (Keycloak username, or `api-key`).
  CERN's audit log only shows the robot DN, so these logs are the only record of who asked.

| Setting | Container | Meaning |
| --- | --- | --- |
| `UPSTREAM_URL` | proxy | `https://fts4-mcp.cern.ch/mcp` |
| `KEYCLOAK_AUDIENCE`, `MCP_RESOURCE_URL` | proxy | `fts-mcp` and `https://fts.af.atlas-ml.org/mcp`, plus the [common variables](../README.md#for-maintainers) |
| `FTS_MCP_URL` | delegate | `https://fts4-mcp.cern.ch` |
| `DELEGATION_HOURS`, `MIN_GAIN_MINUTES`, `CHECK_SECONDS` | delegate | 24, 60 and 1800 by default |
| `X509_USER_PROXY`, `X509_CERT_DIR` | both | `/etc/grid-security-ro/x509up` (the mounted secret) and the OSG CA certificates in the images |

Deployment: [fts_mcp.yaml](../../deploy/mcps/fts_mcp.yaml) (UChicago cluster only).

Troubleshooting:

- `502 The FTS service refused the AF robot credential`: the proxy expired, or the robot DN is
  no longer in the service's gridmap. Check the `x509-secrets` cronjob, then the FTS team.
- Tools answer that there is no valid delegation: check the `fts-delegate` container's log.
