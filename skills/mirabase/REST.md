# REST: the general rules

Use a tool when one exists. Use REST for what the tools do not cover; each `mirabase-*` skill lists the calls it needs.

## Calling

```bash
API="${MIRABASE_API_URL:-https://api.mirabase.io}"
curl -sS -H "Authorization: Bearer $MIRABASE_API_KEY" "$API/v2/whoami"
```

- Read the key from the environment. Never print it or put it in a URL, a file, a commit, a memory or a message.
- `default` works wherever a `{space_id}` is required. `ext:<your id>` names the Space that carries your own `external_id`.
- Paths go in the query string, URL-encoded: `?path=%2Freports%2Fq3.md`.
- Writes that may be retried take an `Idempotency-Key` header. Send the same key only to repeat the identical request within 24 hours.
- The full contract is at `$API/v2/openapi.yaml`, and `$API/llms.txt` describes it in prose. Neither needs the key. Read the operation there before you call a REST route whose body a skill does not show (uploads, `files/batch`, webhooks).

## Errors

Every error body is `{"error": {...}}` with `type`, `code`, `status`, `message`, `retryable`, `request_id`, and often `field` and `remediation: {action, doc_url}`. Branch on `remediation.action`, then on `type`. A `429` carries `Retry-After`: wait that long. `mirabase-setup` has the table.

## Follow a job

`GET /v2/jobs/{job_id}` reports `status`: `queued`, `running`, `succeeded`, `failed` or `cancelled`. Ingest, reprocess, purge, export, import, large tree operations and large merges return a `job_id`. A web page that could not be fetched is reported here, with `error.code` `url_fetch_failed` or `url_no_readable_content`. Poll with a growing pause (1, 2, 4, 8 seconds); do not poll in a tight loop.

## Spaces

| Need | Call |
| --- | --- |
| List the Spaces this key can see | `GET /v2/spaces` |
| Find the Space for one of your users or projects | `GET /v2/spaces?external_id=<your id>` |
| Get or create that Space in one call | `PUT /v2/spaces/ext:<your id>` with `{"name": "..."}` |
| Create a Space | `POST /v2/spaces` with `{"name": "...", "external_id": "..."}` (needs `knowledge:manage`) |
| Read one Space, with your own `read_root` and `write_root` in it | `GET /v2/spaces/{space_id}` |

For a hard boundary between end users, give each user a Space and use, for each user, a key limited to that Space (`allowed_space_ids`). Deleting a Space (`DELETE /v2/spaces/{space_id}`) erases its content and cannot be undone: ask the user first, and never delete the default Space.

## Limits and usage

`GET /v2/limits` lists the limits this deployment enforces, such as `branch_paths`, `branch_checkpoints` and `answer_concurrency`. `GET /v2/usage` reports metered usage per Space.
