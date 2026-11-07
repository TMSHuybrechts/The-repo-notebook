# Notebook history

History answers when a repository was first added to the notebook, not when it
was created on GitHub or cloned locally. It reads the existing `savedAt` field;
refreshing a repository preserves that date. No extra API requests or data
migration are needed. Existing exports retain these dates.

Entries are grouped by local calendar day, newest first, with the exact local
time per repository. Search matches the full repository name. Invalid or missing
dates appear under "Datum onbekend" and are never inferred from GitHub metadata.
Calendar-day grouping does not claim to reconstruct individual import batches.
Only repositories still present in the notebook are included; this is not an
append-only audit log of removed repositories.

The view pages through 50 entries at a time to bound rendered DOM size. Counts
refer to the entire matching set, not just the visible page. Clone events are
deliberately excluded. Selecting an entry clears list filters and opens details.
