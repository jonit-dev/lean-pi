/**
 * The suite must not read the developer's own LeanPi configuration.
 *
 * `configPathFor` walks up from the working directory and then falls back to
 * `$XDG_CONFIG_HOME/leanpi/leanpi.config.yaml` — the machine-wide config the
 * first run writes. That is right for a user running `leanpi` anywhere, and
 * poison for a fixture: a test whose temp directory deliberately has *no*
 * config silently loaded this machine's instead, and one written by
 * `leanpi`'s own first run (all subscription backends) flipped
 * `ownsExecutionLoop` and changed how skills are disclosed — a green suite
 * turning red because a real config appeared in `$HOME`.
 *
 * `$XDG_CONFIG_HOME` moves to an empty directory: it is what config
 * discovery, the credential store and the permission defaults fall back to.
 * `HOME` moves too, because `~/.leanpi/model.json` (a Manual `/model` pin) put
 * every session in plain-chat mode and turned 53 specs red on a machine with a
 * pin. It stays real only for the opt-in specs that assert against the
 * machine's own skill roots (`LEANPI_REAL_SKILLS`, `LEANPI_PRD_REAL_SKILLS`).
 *
 * `$PI_CODING_AGENT_DIR` moves too, to its own empty directory. The shared
 * `attach` export runs `pi-subagents` on every session, and upstream resolves
 * its config from `getAgentDir()` — the process environment — independently of
 * the SDK's `agentDir`. Without this, a fixture session would create and write
 * `~/.pi/agent/extensions/subagent/config.json`, an ambient real-config write.
 * A subprocess smoke sets it in the child environment as well.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.LEANPI_REAL_SKILLS && !process.env.LEANPI_PRD_REAL_SKILLS) process.env.HOME = mkdtempSync(join(tmpdir(), "leanpi-suite-home-"));
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "leanpi-suite-xdg-"));
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "leanpi-suite-agent-"));
