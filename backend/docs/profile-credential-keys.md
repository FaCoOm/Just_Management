# Profile credential keys

Sensitive profile synchronization requires `PROFILE_CREDENTIALS_ENCRYPTION_KEY`, a
random 32-byte key encoded as 64 hexadecimal characters. Keep it in the server
secret manager, backed up independently of the database. Do not log it or place
it in source control. All instances must use the same key configuration.

To rotate, add the old key to `PROFILE_CREDENTIALS_PREVIOUS_KEYS` as a JSON
array of 64-character hexadecimal keys, then set the new current key. Deploy
both changes together to every instance before sending sensitive requests.
New or changed credentials use the current key; existing ciphertext and
idempotency fingerprints remain readable using retained keys. Leave all previous
keys configured while any credentials or sync-run idempotency records may still
depend on them. A retained key must not be removed merely because a deployment
has finished: unchanged credentials are not automatically re-encrypted, and
sync-run records currently have no expiry or fingerprint migration. Removing a
needed key can make credentials inaccessible or turn a legitimate retry into a
conflict. A future audited offline migration of both credential ciphertext and
idempotency records (or explicit reconciliation of all old retries) is required
before retiring a previous key. Loss of a key is not recoverable from the DB.

The API rejects sensitive operations when the current key or previous-key
configuration is malformed. Ordinary non-sensitive sync remains available.

## Reading profile credentials

Ordinary operator profile and revision reads exclude credentials. A caller
explicitly requesting credentials must make a separate
`GET /api/sync/v1/listing-profiles/:id/credentials?sourceAccount=<account>&includeSensitive=true`
request with an `X-Sync-Api-Key` authorized for that account and the
`profiles:sensitive` scope. `includeSensitive` is a non-secret opt-in signal,
not a credential; send it only after the user has opted in. An absent, repeated,
or non-`true` value returns HTTP 400 with `SENSITIVE_READ_OPT_IN_REQUIRED`;
a key lacking the scope returns HTTP 403 with `SYNC_SCOPE_DENIED`. The response
is `Cache-Control: no-store`. Never put API keys or returned credential values
in URLs or logs.
