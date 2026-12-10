# Task Roadmap

- [x] Sticker Print History — buyer details page: print option with filters (done, verified)
- [x] CCTV Daily Check List — saves now visible: cloud fetch paginates past the 1000-row API cap; auto-save (auto-fill of missing checklists) removed (done, verified end-to-end)
- [x] CCTV — Daily Reports count per NVR (not one shared number); instant reload from local copy; save/delete stays separate per NVR (done, verified)
- [x] CCTV daily checklists — stop stale reads and surface permission-blocked deletes instead of reporting false success (implemented with regression tests)
- [ ] CCTV — keep the latest two months in Cloud and move older history to IndexedDB (migration runs on an authorized online checklist load; live data move not run in this preview)
