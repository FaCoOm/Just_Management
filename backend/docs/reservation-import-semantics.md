# Reservation import semantics

Reservation imports are incremental, including watched folders, email, Google Sheets, and the reservation seed script. Matching source references update existing bookings without changing their historical room assignments or allocations. New bookings require a current, uniquely mapped active room. Bookings absent from an import remain unchanged; an import is not a complete snapshot and does not delete or cancel omitted bookings.

Explicit `replaceMode: true` is unsupported because destructive replacement cannot safely preserve historical reservations. Multipart requests return HTTP 409 with `REPLACE_MODE_UNSUPPORTED`; direct service calls return the same error for both live runs and dry runs. Use incremental import instead.
