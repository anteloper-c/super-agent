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

- Use an empty stateDir on first migration. Keep the old instance stopped and backed up.
  Do not copy an old database or marker. A fresh store has no previous deduplication history.
  Restarts of the same v2 profile resume work, evaluations and pending deliveries.
  Keep the state directory, repository and intake rules together.
- Windows local control is opt-in. The supervisor supplies the instance ID,
  control directory and Web port. A hold file blocks new intake. Existing tasks
  and replies may continue. Keep authenticated loopback-only Web access.
- GitHub uses stream baselines, cursors and event IDs. New comments and edits
  on old threads can qualify. Configure optional `githubExcludedThreads`
  before first start. For Flinro, merge [the required exclusion](../examples/flinro.cordis.patch.yml)
  into the new profile before enabling GitHub. Never import the old assignment.
  Use /yuer07 and review the sender list in the local settings.
- Before switching, ensure the supervisor and panel recognize the desktop
  executable, profile and plugin digest. Require a drained, stopped original
  host and a consistent backup. Leave intake paused until runtime compatibility
  has been verified. Never assume a zero ticket count alone means shutdown.
- For rollback, keep intake paused and confirm the candidate has exited before
  restoring the previous launcher and compatible profile. Reconcile any writes
  before reverting state to avoid duplicate processing. Do not automatically resume intake.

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


## Windows multi-instance panel

Use one copy of SuperAgent.exe with a local instances.json next to it. Each row
in [the example registry](../windows/instances.example.json) identifies an
independently provisioned host. The selector changes the visible instance.
Selecting a row and opening the panel do not start a service. With multiple
instances the tray and command-line shortcuts open the panel instead of
controlling a previously selected service. Use the visible buttons to act.

Build from the repository root with Windows .NET Framework 4.8. Pass
/win32icon with the existing status icon if desired.

    $csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
    & $csc /nologo /target:winexe /optimize+ /codepage:65001 /r:System.Web.Extensions.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll /win32manifest:windows\Manager.manifest /out:SuperAgent.exe windows\Manager.cs

Keep the executable, windows/SuperAgent-Host.ps1, windows/DesktopCli.ps1 and
instances.json together in an operator-controlled directory outside the repo.
Use one desktop shortcut to SuperAgent.exe with the argument status. The status view
never starts a host. The preview argument followed by a PNG output path
renders a view and exits without registering control events. Treat rendered
screenshots as private when connected to a live instance.

The manager checks the reported host PID, the exact executable path, the
process start time and a fresh heartbeat. Missing or stale data must not be
interpreted as zero pending tasks. The installed supervisor creates a hold
marker on each manual start when it is absent. Resume is a separate action.
Closing the window hides the manager. Use safe shutdown to drain work before
stopping the host. Leaving the tray alone does not stop the host.


### Provisioning a new instance

1. Use a unique id (lowercase ASCII letters, digits and hyphens, 1–40 characters),
   display name, local absolute root without a trailing slash, DSH profile and
   loopback port (1024–65535). Use trusted absolute desktopRoot and pwsh paths
   (PowerShell 7.2+). Each root must have separate control, review, home, state,
   work and dsh-home directories. Do not use aliases to share a directory.
   Keep one GitHub repository per instance. Do not run two consumers for the
   same repository.
2. Separately provision the reviewed bundle and authenticated DSH profile in
   dsh-home\profiles\<profile>. Configure stateDir as <root>\state and the Web
   listener as 127.0.0.1 on the registered port. The supervisor sets DSH_HOME
   and passes only the selected profile to the desktop CLI. It does not install
   dependencies, create credentials or reuse a different process factory.
   Provision model, Git and Worker access separately. Keep sources disabled.
3. Prepare a trusted local host-pins.json in the instance root. Use the matching
   id, root, profile and numeric port. The cli field is the SHA-256 of
   DesktopCli.ps1. The desktop object has the three desktop hashes Exe, Asar
   and Cmd described above. The files object maps these exact paths relative
   to the profile directory to reviewed SHA-256 values (escape backslashes
   in JSON).

       package.json
       cordis.yml
       cordis.patch.yml
       node_modules\dsh-superagent\package.json
       node_modules\dsh-superagent\lib\index.js
       node_modules\dsh-superagent\lib\worker-shim.exe

   Set pinsSha256 in the registry to the reviewed SHA-256 of host-pins.json.
   Placeholder values intentionally fail validation. Protect the registry,
   supervisor scripts and instance directories as trusted local files.
4. Restart the panel after registry changes. The supervisor creates a hold marker
   and passes SUPERAGENT_INSTANCE_ID, SUPERAGENT_CONTROL and SUPERAGENT_WEB_PORT
   into the selected host. The plugin checks the state path and loopback binding
   before creating its Runtime. Startup, authenticated login, Worker execution
   and receipt delivery require separate deployment acceptance.

### Legacy supervisor compatibility

To manage the existing Flinro installation without moving it, add a row with
legacy set to true, the original root D:\Projects\Super-agent-Instance, port
13080, actual profile, executable locations, id and display name. Omit
pinsSha256 for this row. The panel uses the existing Flinro-Host.ps1 with
its original integrity checks and FLINRO_CONTROL. The optional node field is
the absolute path of a legacy Node host. Keep the original path link intact.
Do not run two panels for the same instance. To roll back the panel, exit
its tray process and open the previous panel without changing the data root.

### Reading the panel

**Account** is the GitHub execution account. Select **Language** in the tray menu
to switch between English (default) and Simplified Chinese. This changes only
the desktop UI. The choice is saved locally in language.txt.

| Role | What the panel shows |
| --- | --- |
| Orchestrator | DSH and the configured assessment model (`eval.model`) for routing requests. |
| Worker | DSH and the configured execution model (`executor.model`) for ticket work. |
| Subagent | Running, locally registered DSH child agents of workers, including nested children. |

A role without a reported model shows only DSH. Existing sessions may have
their own model selections. The Subagent row is hidden when no running child
is reported. External executions without local DSH sessions are not inferred
from installed tools. Older hosts report only the Worker model.

**Runtime** identifies the desktop-bundled or standalone DSH CLI. **Host PID**
belongs to the service process. **Pending threads** counts conversations with
input waiting for processing or evaluation. Use **Appearance** in the tray
menu to follow Windows or choose a light or dark theme.

### Opening the local management page

Use **Open dashboard** in the running Windows panel, including after a browser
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

### Windows shutdown evidence

The controller waits for six continuous idle seconds after a stop request.
Its final heartbeat carries this launch's unique `stopGeneration` before it
signals SIGINT. The supervisor records the raw exit code in `review/host-status.json`.
It accepts 130 only for this child, instance, port and generation with a
complete drained heartbeat. Missing evidence, a canceled stop or any outstanding
work leaves a nonzero exit in `failed-exit`. Deploy the matching host script
and plugin together. Existing failure records still require reconciliation.
