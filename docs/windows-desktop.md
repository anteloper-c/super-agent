# Windows desktop CLI integration

This branch contains the Super-agent plugin and its Windows Worker launcher.
It does not distribute a DSH runtime, a tray application or a configured instance.

## Building the plugin

Use the pinned development dependencies in the checkout. On Windows, run the
following from the repository root with the .NET Framework x64 compiler available.

    pnpm typecheck
    pnpm build
    .\windows\Build-WorkerShim.ps1

The JS build can empty lib, so compile the helper last. Include lib (with
worker-shim.exe), package.json, cordis.patch.yml, locale, prompts, skills,
README.md and LICENSE in the plugin directory. Provide proper-lockfile and zod
at the pinned versions. Resolve DSH peers from the selected host. Do not mix
standalone DSH packages with the desktop runtime.

The desktop candidate targets the 0.3.0-rc.4 CLI shipped under
resources\runtime\cli\bin\dsh.cmd. The host selects the model catalog and
session history interfaces at runtime. The old API is still supported.
A candidate profile uses @deepseek-ai/dsh-base, @deepseek-ai/dsh-web-app and
dsh-superagent. Check the profile with --dump-config using isolated paths and
no account material. Dumping a configuration does not exercise the Web host,
the Worker or the GitHub intake path. Schema export on this desktop version
reported loader tree diagnostics for built-in and Super-agent presets.

## Transition and rollback

- Keep the existing absolute stateDir, immutable UTC cutoverAt, settings
  revisions and receipt history together. A new empty store loses deduplication.
  Never point two hosts at the same data, even with different profile names.
- The Windows local control integration is opt-in. It requires FLINRO_CONTROL
  to equal the directory specified in src/app/local-control.ts. A persistent
  hold file there suspends new intake. A pause does not cancel work or replies
  already in progress. Preserve authenticated loopback-only Web access.
- The GitHub reader requires a matching repository and server-side creation
  evidence for both the thread and event. A new comment on an old thread
  does not qualify. Missing evidence is rejected. No repository or issue
  number is special. The effective Windows boundary is the first saved
  release of command intake, at or after the configured UTC cutover.
  Optional profile setting `githubExcludedThreads` accepts a list of
  `owner/repository#number` entries (empty by default). Changing that
  list requires a new state directory and cutover.
  The command prefix is /yuer07. Keep sender policy in the local configuration.
- Before switching, ensure the supervisor and panel recognize the desktop
  executable, profile and plugin digest. Require a drained, stopped original
  host and a consistent backup. Leave intake paused until runtime compatibility
  has been verified. Never assume a zero ticket count alone means shutdown.
- For rollback, keep intake paused and confirm the candidate has exited before
  restoring the previous launcher and compatible profile. Reconcile any writes
  before reverting state to avoid duplicate processing. Do not roll back the
  history boundary or automatically resume intake.

Keep profiles, keys, helper configuration, local logs and ticket data outside Git.


## Desktop CLI descriptor (PowerShell 7)

The function in windows/DesktopCli.ps1 prepares a ProcessStartInfo without
starting anything. It takes a blank executable and argument list, an existing
private environment, the desktop installation root, a profile name and a
hashtable of reviewed SHA-256 pins. The keys Exe, Asar and Cmd correspond to
DeepSeek Harness.exe, resources/app.asar and resources/runtime/cli/bin/dsh.cmd.
Keep the pins local and protect their integrity in the supervisor. On a desktop
update, review the wrapper and the plugin compatibility before changing pins.

Call the function after constructing the environment so the Electron mode
variable survives. It uses the desktop wrapper's direct executable and four
separate arguments. This lets the supervisor track the host PID rather than a
temporary shell. A controller that recognizes only node.exe cannot reliably
manage this host. Keep the descriptor staged until the controller can check
the exact path, process generation, PID and a current application heartbeat.


## Flinro control panel on Windows

The panel in windows/Manager.cs is for the local Flinro installation. It
expects an instance root one directory above its executable, a matching
Flinro-Host.ps1 in that root, and the installed PowerShell 7 runtime. Review
the executable paths and display labels before using it on another machine.
The authenticated Web panel listens on 127.0.0.1:13080. Local account data,
profile files and the machine-specific process factory stay outside this repo.

Build from the repository root with Windows .NET Framework 4.8. Pass
/win32icon with the existing status icon if desired.

    $csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
    & $csc /nologo /target:winexe /optimize+ /codepage:65001 /r:System.Web.Extensions.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll /win32manifest:windows\Manager.manifest /out:SuperAgent.exe windows\Manager.cs

Place the resulting executable in the instance scripts directory. Keep one
desktop shortcut to SuperAgent.exe with the argument status. The status view
never starts a host. The preview argument followed by a PNG output path
renders a view and exits without registering control events. Treat rendered
screenshots as private when connected to a live instance.

The manager checks the reported host PID, the exact executable path, the
process start time and a fresh heartbeat. Missing or stale data must not be
interpreted as zero pending tasks. The installed supervisor creates a hold
marker on each manual start when it is absent. Resume is a separate action.
Closing the window hides the manager. Use safe shutdown to drain work before
stopping the host. Leaving the tray alone does not stop the host.


### Opening the local management page

Use **打开管理页** in the running Windows panel, including after a browser
session expires. A direct request to the bare loopback URL without a valid
cookie can return HTTP 401. Keep DSH's native token provider enabled.
The panel uses a separate local request file containing the host PID,
generation and request time. The owner process asks the desktop DSH
webserver/entry-url event for its browser login entry. Only the configured
loopback origin is accepted. The entry is passed via standard input to a
fixed Windows browser launcher. It does not go into the request file, status
file or panel. The launcher reports dispatch only, not a successful login.

Use this integration only on a trusted single-user Windows instance. Keep
the control directory private to the operator. Install the panel and plugin
together. Older hosts without this integration leave the button disabled.
