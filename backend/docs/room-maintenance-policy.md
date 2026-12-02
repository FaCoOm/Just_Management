# Room maintenance policy

`seed:rooms-sot` and `merge:surplus-rooms` are read-only diagnostics. Both
reject `--apply` before querying the database, including with `--strict`.
Use the room inventory operator APIs for changes; a diagnostic plan is not
authorization to delete, merge, recreate, or reassign historical records.
Strict check output describes hypothetical differences, not approved deletions.

The current 43-room baseline retires Theo B20.12A. The old merge specification
for `B20.12A Main` targeted that retired room and cannot be validated against
the current baseline. It has been removed from the merge specifications; the
check reports it as unresolved for manual investigation instead of inferring a
replacement. Existing records and history are not modified. A successful
specification validation does not mean this historical identity is resolved.
