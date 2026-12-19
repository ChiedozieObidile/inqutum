# Safe cancellation of imports and exports (#288)

A cancelled run must never leave half a result: an import is either fully
committed or fully rolled back, and an export either stores a complete artifact
or none.

## Imports

`applyImport(db, plan, { signal })` and `rollbackImport(db, snapshot, signal)`
check the `AbortSignal` at these points:

1. before a connection is taken, so a run cancelled before it starts never connects;
2. before every row;
3. once more before `COMMIT`.

On abort the transaction is rolled back, the connection is released and
`ImportCancelledError` is thrown. An abort that arrives **after** `COMMIT` is
ignored: the rows have landed, and the caller still receives the snapshot,
which is the only undo.

CLI (`npm run db:import`):

| Event | Result |
|-------|--------|
| First `Ctrl-C` / `SIGTERM` | Cancels at the next row boundary, rolls back, exits `130`. |
| Second `Ctrl-C` | Exits immediately. PostgreSQL aborts the open transaction when its backend sees the connection is gone: at once if it is waiting for the next command, or after the running statement otherwise. |
| Signal after `COMMIT` | Ignored. The snapshot file is still written, and the command reports success. |

## Exports

`POST /api/exports` passes an `AbortSignal` to `ExportService.create`, which
checks it between storage pages. The signal fires when:

- **the client disconnects** (the response emits `close` before it was written): generation stops, nothing is stored or audited, and no response is sent;
- **the deadline passes** (`timeoutMs`, default 30 s): `503 EXPORT_TIMED_OUT` with `retryable: true`.

The artifact is stored only after the last page, so a cancelled export leaves
nothing to clean up.

## Retry and authorization

- **Retry:** re-run the same import plan or re-send the same export request. Neither cancellation path leaves state behind that a retry would collide with.
- **Authorization:** an export for another wallet is refused with `403` before any work starts, so there is nothing to cancel. Import cancellation is local to the process that holds the database credentials.

## Operational edge cases

- A cancel arriving while a row's SQL statement is running takes effect when that statement returns. Statements are single-row, so the delay is bounded.
- Very large exports should narrow `from` / `to` instead of raising the deadline. `truncated: true` still marks a capped export.

## Contract and migration

- `ApplyOptions.signal` and the `rollbackImport(…, signal)` argument are optional.
- `POST /api/exports` adds `503` (documented in `API_CONTRACT`).
- No schema change. Roll back by reverting the commit.

## Long-running Repair Jobs and Bounded Batches (#472)

- **`ResumableRepairService`:** `startRepairJob` and `resumeRepairJob` accept optional `signal?: AbortSignal` and `onCleanup?: () => Promise<void> | void`. Cooperative cancellation is checked before and between batches; on abort or `cancelRepairJob(jobId, reason)` (`POST /api/ops/repair-records/jobs/:id/cancel`), registered cleanups run in LIFO order (continuing even if one throws), active tracking is cleared, and the last committed cursor is persisted with `status: 'cancelled'`, `cancelledAt`, and `cancellationReason`.
- **Recovery / Retry:** A cancelled repair job can be safely resumed from its persisted cursor via `resumeRepairJob(jobId)` (or `POST /api/ops/repair-records/jobs/:id/resume`), clearing cancellation metadata without repeating already-committed batches. Completed jobs refuse cancellation with `409 REPAIR_JOB_ALREADY_COMPLETED`; cancelling an already-cancelled job is idempotent.
- **`MemoryBoundedBatchProcessor`:** `BatchConfig` accepts optional `signal?: AbortSignal` and `onCleanup`, and `cancel(batchId, reason?)` cooperatively aborts active batches, runs LIFO cleanups, marks the batch checkpoint `cancelled`, and releases `activeProcessing` so subsequent retries succeed. Role authorization (`OWNER`, `ADMIN`, `OPERATOR`) is enforced before any work or cleanup registration.
- **Authorization & Rollback:** `POST /api/ops/repair-records/jobs/:id/cancel` is gated behind `requireAdmin` (`Authorization: Bearer $JOBS_ADMIN_TOKEN`) and audited as `MAINTAINER_ACTION`. All new options and fields are additive; roll back by reverting the commit.
