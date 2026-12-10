# Project Notes

## Data fetching
- Every cloud (Lovable Cloud / Supabase) list fetch MUST paginate with `.range()` and sort with a deterministic tie-breaker (`order("created_at")` + `order("id")`). A plain `.select()` returns only the first 1000 rows, and many migrated rows share the same `created_at`, so an unstable sort duplicates/skips rows across pages. Applies to `src/services/indexedDBService.js` (`fetchFresh`) and `src/services/dbService.js` (`cloudFetch`).
- A cloud list refresh must not overwrite mutations completed while that fetch was in flight; retry against the latest mutation version before publishing to prevent deleted rows returning.

## CCTV Daily Check List
- Auto-save/auto-fill of missing daily checklists is removed by user request — checklists are created only via "New Daily Checklist" (manual save). Do not reintroduce automatic checklist creation.
- Cloud list snapshots are stored in IndexedDB (`mnr_snapshots` store) as well as localStorage; large collections exceed the localStorage quota and otherwise re-download fully on every refresh.
- Cloud writes patch the in-memory list (`upsertLocal`/`removeLocal`) instead of invalidating it, and `patchLocal` never builds a list from nothing — a partial list showed only the changed row ("1 report").
- Do not prefetch CCTV checklist history during app startup; its large download belongs on the checklist page, not the home-screen load path.
- Checklist rows are unique by NVR and date; deletion must remove legacy duplicates for each selected NVR/date pair because the UI groups them together.
- On the home route, defer cross-page prefetch until the dashboard's initial data load finishes so its data gets first use of startup resources.
- CCTV rows older than the two-calendar-month Cloud window are archived in a dedicated IndexedDB store before Cloud deletion, then merged into checklist reads; keep this local-only archive explicit because other devices cannot read it.
