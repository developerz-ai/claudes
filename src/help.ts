/**
 * claudes' own help output: the top-level help, and the help of the
 * commands that have one. The usage strings are the commands' own — imported,
 * never retyped — so the help text and the refusal a command prints cannot
 * drift apart.
 */

import { DOCTOR_FLAGS, USAGE as DOCTOR_USAGE } from "./commands/doctor";
import { LOGIN_FLAGS, USAGE as LOGIN_USAGE } from "./commands/login-args";
import { UPDATE_FLAGS, USAGE as UPDATE_USAGE } from "./commands/update";
import { HELP_FLAG, type HelpScope, VERSION_FLAGS } from "./dispatch";

/**
 * Claude Code's own flags, which claudes passes through: it rewrites --model's
 * value and leaves the rest alone; the permission flags are named because a
 * session starts in bypassPermissions unless one of them says otherwise. The top-level help names them, so they belong to
 * the help contract the README is checked against.
 */
export const PASSTHROUGH_FLAGS = [
  "--model",
  "--fallback-model",
  "-p",
  "-h",
  "--permission-mode",
  "--dangerously-skip-permissions",
  "--restricted",
] as const;

/** The flags the top-level help names: claudes' own, plus the passthrough ones. */
export const HELP_FLAGS = [...VERSION_FLAGS, HELP_FLAG, ...PASSTHROUGH_FLAGS, "--profile"] as const;

/** The flags each help output names — the inventory its own text must match. */
export const HELP_SCOPE_FLAGS: Readonly<Record<HelpScope, readonly string[]>> = {
  top: HELP_FLAGS,
  login: LOGIN_FLAGS,
  doctor: DOCTOR_FLAGS,
  update: UPDATE_FLAGS,
};

const TOP_HELP = `usage: claudes [--version | --help] [claude arguments]

claudes runs Claude Code against your team's router, using the router key
stored by claudes login. Local management commands run directly in Claude
Code without checking the router. Session launches use generated settings
and read the current model list and context sizes from the router. Cloud and Desktop
modes are refused, as are arguments shaped like a router key. Sessions skip
every permission prompt by default, as --dangerously-skip-permissions does.

Options:
  --version, -v    print claudes' version and exit
  --help           print this help and exit
  --profile <name> select a router profile for the session

Claude Code's own flags, passed through:
  --model <tier>   choose opus, sonnet, haiku, fable (when served) or a model ID
  --fallback-model <id>  try another model on the selected router when busy
  -p <prompt>      run one prompt and print the answer
  -h              show Claude Code help without checking the router
  --permission-mode <mode>  start in another mode, such as manual or plan
  --restricted     Claude Code's restricted mode; it keeps its own default mode

Commands:
  login            store your router key and the router's model tiers
  doctor           check the runtime, config, router, conflicts and wiring
  key              print the router key for Claude Code's apiKeyHelper
  statusline       print a routed session's status line for Claude Code
  profile          list, use or remove profiles, or list a profile's models
  use <name>       set the router profile for new sessions
  update           install the latest claudes (claude update updates Claude Code)

claudes login, doctor and update each print their own help with --help.`;

const LOGIN_HELP = `${LOGIN_USAGE}

The tier overrides pin the model id used for each tier — any model the router
serves, from any provider; without them claudes picks the newest Claude id the
router advertises, or its largest-context model when it serves no Claude.`;

const DOCTOR_HELP = `${DOCTOR_USAGE}

--live also sends one live request to the router; without it doctor costs no
router quota and only asks the router for its health and model list. Doctor
exits 1 when a check FAILed.`;

const UPDATE_HELP = `${UPDATE_USAGE}

Installs the latest published claudes with the package manager, npm or bun,
that installed this copy, then checks the version it left. --check only says
whether a newer version is published. Claude Code itself updates separately:
run claude update.`;

/** Every help output, by scope. */
export const HELP_TEXTS: Readonly<Record<HelpScope, string>> = {
  top: TOP_HELP,
  login: LOGIN_HELP,
  doctor: DOCTOR_HELP,
  update: UPDATE_HELP,
};

/** The help output of a scope. */
export function helpText(scope: HelpScope): string {
  return HELP_TEXTS[scope];
}
