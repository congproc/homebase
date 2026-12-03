# Homebase Agent API (v1)

The machine-readable contract lives in [openapi.json](./openapi.json) (`openapi: "3.1.0"`, `info.version: "1"`).

Over Tailscale Serve, `/api/v1/identity` and `/api/v1/summary` are readable cross-origin (GET only, no credentials) from origins in `access.allowedOrigins`.

## Versioning Policy

- **Path versioning:** The Homebase 2.0 agent API is served under `/api/v1/*`.
- **Additive changes within `v1`:** Within protocol version `1`, the agent may add new endpoints, new optional query parameters, new optional fields on existing response payloads, or new capability identifiers. Clients **must ignore unknown fields** in JSON responses.
- **Breaking changes:** Removing or renaming fields, changing field types, or altering error semantics requires a new major path prefix (`/api/v2/*`) and a corresponding `protocol.version` increment.
- **Legacy routes:** Unversioned `/api/*` endpoints remain available for backwards compatibility until Homebase **3.0**. New clients and multi-host controllers should target `/api/v1/*` exclusively.

## Bootstrap: `GET /api/v1/identity`

`GET /api/v1/identity` is the **only** `/api/v1/*` endpoint that is **not** wrapped in `Envelope`. It returns a flat bootstrap document:

```json
{
  "hostId": "550e8400-e29b-41d4-a716-446655440000",
  "displayName": "homeserver",
  "agentVersion": "2.0.0",
  "protocol": { "version": 1, "min": 1 },
  "platform": "Linux 6.8.0-generic",
  "capabilities": ["status", "metrics", "storage", "services", "ai", "power", "energy", "events", "actions", "traffic", "alerts", "update"],
  "warnings": [],
  "time": 1764665000000
}
```

### How Clients Should Treat `identity`

1. **Fetch `identity` first** during connection bootstrap before calling any other `/api/v1/*` endpoint.
2. **Check protocol compatibility** by confirming the client supports a version in `[protocol.min, protocol.version]`.
3. **Verify `hostId` before trusting a saved endpoint.** A client connecting to a previously paired or saved URL/host must compare the returned `hostId` (a persistent UUIDv4) against the saved `hostId` for that endpoint. If they differ, abort and alert the user rather than caching credentials or sending `POST` requests—an IP address, DNS name, SSH tunnel, or Tailscale route may now point at a different machine.
4. **Surface `warnings`** (such as `machine-changed` or `regenerated`) so the operator knows if `/etc/machine-id` changed underneath an existing identity or if a corrupt `identity.json` had to be regenerated.

## Response Envelope

Every `/api/v1/*` endpoint except `GET /api/v1/identity` returns a JSON envelope.

### Success (`Envelope`)

```json
{
  "protocol": 1,
  "hostId": "550e8400-e29b-41d4-a716-446655440000",
  "agentVersion": "2.0.0",
  "generatedAt": 1764665000123,
  "data": {}
}
```

| Field | Type | Description |
| --- | --- | --- |
| `protocol` | `integer` (`1`) | Active agent protocol version. |
| `hostId` | `string` (UUIDv4) | Persistent identifier of the responding host. |
| `agentVersion` | `string` | Running Homebase agent version. |
| `generatedAt` | `integer` (ms) | Unix timestamp in milliseconds when the response was produced. |
| `data` | `any` | Endpoint-specific payload (mirrors the legacy `/api/*` response body on versioned mirror routes). |

### Error (`ErrorEnvelope`)

```json
{
  "protocol": 1,
  "hostId": "550e8400-e29b-41d4-a716-446655440000",
  "error": {
    "code": "wrong_host",
    "message": "X-Homebase-Host does not match this host"
  }
}
```

`hostId` is `null` when the host identity is unavailable.

## Error Codes

`error.code` is drawn from a fixed, machine-readable enum:

| Code | Typical HTTP Status | Meaning |
| --- | --- | --- |
| `unauthorized` | — | Reserved; not emitted by the v1 agent today. Access denials (identity, host, origin, role) return `403 forbidden`. |
| `forbidden` | `403` | Request denied by host/origin/user access control, invalid `X-Server-Token`, or insufficient role. |
| `not_found` | `404` | Unknown endpoint or method (route not in this contract). A missing resource on a known endpoint returns `400 bad_request`. |
| `bad_request` | `400` | Malformed JSON, missing/invalid parameters, unsupported action, or rejected operation. |
| `wrong_host` | `409` | `X-Homebase-Host` header does not match this agent's `hostId`. |
| `too_large` | `413` | Request body exceeds the `32768`-byte (`32 KiB`) limit. |
| `unsupported_media_type` | `415` | `POST` request is missing `Content-Type: application/json`. |
| `internal` | `500` | Unexpected internal agent error. |

After transport access is verified, the router returns `404 not_found` for unknown routes or methods before checking POST headers or role authorization. Unauthenticated denials in the audit log are rate-limited to a burst of 20 and a refill of 20 per minute. Suppressed denials are counted in a summary record.

## Host Binding & POST Security

Every `POST /api/v1/*` request must satisfy all of the following:

1. **`X-Server-Token` header (required):** Must match the per-process random hex token returned in `GET /api/v1/status` (`data.token`; the legacy `/api/status` returns the same token) — it changes when the agent restarts. A missing or mismatched token fails with `403 forbidden`.
2. **`X-Homebase-Host` header (required):** Must exactly equal the target agent's `hostId` UUID (obtained from `GET /api/v1/identity`). If it does not match, the agent refuses the mutation with **`409 Conflict`** and `error.code = "wrong_host"`. This prevents cross-host misdirection when managing multiple Homebase agents.
3. **`Content-Type: application/json` (required):** Requests without an `application/json` media type fail with **`415 unsupported_media_type`**.
4. **Body size limit:** Request bodies must be at most **`32768` bytes**; larger bodies fail with **`413 too_large`**.

## Roles (`x-homebase-role`)

Every operation in `openapi.json` declares `x-homebase-role` with one of three ordered roles:

- **`viewer`**: Read-only host identity, capabilities, telemetry, status, and top-level storage summary.
- **`operator`**: Detailed storage inspection, routine service/container/tmux/agent/desktop actions, power/profile/alert/traffic controls, storage scans, and update checks.
- **`owner`**: High-impact host mutations—machine reboot/poweroff, applying self-updates, and storage cleanup, deletion, or trash restoration/purging.

For `POST` endpoints whose required role varies with `body.action`, `x-homebase-role` is set to the **maximum** role required by any action on that endpoint, and `x-homebase-role-by-action` maps each valid `action` value to its exact role:

- `POST /api/v1/update` (`x-homebase-role: owner`):
  - `check` → `operator`
  - `apply` → `owner`
- `POST /api/v1/storage` (`x-homebase-role: owner`):
  - `scan`, `cancel` → `operator`
  - `cleanup`, `delete-prepare`, `delete`, `delete-prepare-many`, `delete-many`, `trash-restore`, `trash-purge` → `owner`

### Role Matrix

| Role | Endpoints |
| --- | --- |
| `viewer` | `GET /api/v1/identity`, `GET /api/v1/summary`, `GET /api/v1/discovery`, `GET /api/v1/capabilities`, `GET /api/v1/status`, `GET /api/v1/power`, `GET /api/v1/energy`, `GET /api/v1/profile`, `GET /api/v1/advisor`, `GET /api/v1/desktop`, `GET /api/v1/machine`, `GET /api/v1/update`, `GET /api/v1/alerts`, `GET /api/v1/traffic`, `GET /api/v1/ai/limits`, `GET /api/v1/storage` |
| `operator` | `GET /api/v1/storage/trash`, `GET /api/v1/storage/cleanup`, `GET /api/v1/storage/item`, `GET /api/v1/storage/tree`, `POST /api/v1/action`, `POST /api/v1/alerts`, `POST /api/v1/traffic/control`, `POST /api/v1/profile`, `POST /api/v1/power`, `POST /api/v1/update` (`check`), `POST /api/v1/storage` (`scan`, `cancel`) |
| `owner` | `GET /api/v1/fleet/origins`, `POST /api/v1/fleet/origins`, `GET /api/v1/setup`, `POST /api/v1/setup`, `POST /api/v1/machine`, `POST /api/v1/update` (`apply`), `POST /api/v1/storage` (`cleanup`, `delete-prepare`, `delete`, `delete-prepare-many`, `delete-many`, `trash-restore`, `trash-purge`) |
