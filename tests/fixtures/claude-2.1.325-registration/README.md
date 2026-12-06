# Native Claude registration fixture

Captured from Claude Code 2.1.325 on 2026-12-06, after the real compiled installer 0.11.7 ran `install wicked-garden --offline --claude-home <scratch-config>` in an empty HOME. The native CLI wrote `plugins/installed_plugins.json`, `plugins/known_marketplaces.json`, and `settings.json`; their structures and values are retained, with the scratch config root replaced by `__CONFIG_DIR__`. `plugin.json` is the name/version projection of the actual installed Garden 12.72.0 manifest.

The real native `plugin update wicked-garden@wicked-garden` was then forced to fail through an SSH transport that exits 255. The original installer exited 1 and uninstalled the healthy prior record, also clearing its enabled setting. These fixture files are the state before that failure, not manually invented store JSON. Test fault injection simulates command failures, partial writes, and the synthetic scope variants described below, using this captured store shape.

Only the user-scope record was captured from the native writer. Project/managed cases are synthetic scope variations of that captured shape, used to exercise the installer planner and cleanup policy; they do not certify native writer fidelity for those scopes or project identity fields. Tests parse the fixture and rebuild path fields with path.join for the current platform.
