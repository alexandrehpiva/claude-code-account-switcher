/**
 * Fixed scripts of the desktop channel. They are constants: the message, the title and the button labels never
 * become part of a script. They arrive as data, in the argument list (AppleScript `argv`) or as base64 JSON on
 * standard input (PowerShell), so nothing in a message can be run as code.
 */

/** AppleScript: a notification. argv = [title, text]. */
export const MACOS_NOTIFY_SCRIPT: readonly string[] = [
  "on run argv",
  "display notification (item 2 of argv) with title (item 1 of argv)",
  "end run",
];

/**
 * AppleScript: a dialog with up to three buttons that gives up by itself. argv = [title, text, timeoutSeconds,
 * button...]. Prints `ANSWER <button>` or `TIMEOUT`; Cancel (or a closed session) exits non-zero.
 */
export const MACOS_DIALOG_SCRIPT: readonly string[] = [
  "on run argv",
  "set theTitle to item 1 of argv",
  "set theText to item 2 of argv",
  "set theTimeout to (item 3 of argv) as integer",
  "set theButtons to items 4 thru -1 of argv",
  "with timeout of (theTimeout + 30) seconds",
  "set theReply to display dialog theText with title theTitle buttons theButtons default button (item 1 of theButtons) giving up after theTimeout",
  "end timeout",
  'if gave up of theReply then return "TIMEOUT"',
  'return "ANSWER " & (button returned of theReply)',
  "end run",
];

/** Windows PowerShell 5.1 (the `powershell.exe` that ships with Windows); reads base64 UTF-8 JSON from stdin. */
const POWERSHELL_READ_INPUT = [
  "$ErrorActionPreference = 'Stop'",
  "$raw = [Console]::In.ReadToEnd()",
  "$data = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($raw.Trim())) | ConvertFrom-Json",
];

/**
 * A toast through Windows.UI.Notifications (no extra module). The text goes in as a text node, never as XML. If the
 * toast cannot be shown (no registered app id, notifications off) a tray balloon is tried.
 */
export const WINDOWS_NOTIFY_SCRIPT: string = [
  ...POWERSHELL_READ_INPUT,
  "try {",
  "  [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
  "  [void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]",
  "  $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
  "  $nodes = $xml.GetElementsByTagName('text')",
  "  [void]$nodes.Item(0).AppendChild($xml.CreateTextNode([string]$data.title))",
  "  [void]$nodes.Item(1).AppendChild($xml.CreateTextNode([string]$data.text))",
  "  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
  "  $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
  "  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)",
  "} catch {",
  "  Add-Type -AssemblyName System.Windows.Forms",
  "  Add-Type -AssemblyName System.Drawing",
  "  $icon = New-Object System.Windows.Forms.NotifyIcon",
  "  $icon.Icon = [System.Drawing.SystemIcons]::Information",
  "  $icon.Visible = $true",
  "  $icon.ShowBalloonTip(10000, [string]$data.title, [string]$data.text, [System.Windows.Forms.ToolTipIcon]::Info)",
  "  Start-Sleep -Seconds 8",
  "  $icon.Dispose()",
  "}",
].join("\n");

/**
 * A Windows Forms dialog with one button per label (a MessageBox only offers fixed button sets) that closes by
 * itself after `timeoutSeconds`. Prints `ANSWER <index>`, `TIMEOUT` or `DISMISSED` (window closed).
 */
export const WINDOWS_DIALOG_SCRIPT: string = [
  ...POWERSHELL_READ_INPUT,
  "Add-Type -AssemblyName System.Windows.Forms",
  "Add-Type -AssemblyName System.Drawing",
  "[System.Windows.Forms.Application]::EnableVisualStyles()",
  "$script:chosen = -1",
  "$script:timedOut = $false",
  "$form = New-Object System.Windows.Forms.Form",
  "$form.Text = [string]$data.title",
  "$form.TopMost = $true",
  "$form.StartPosition = 'CenterScreen'",
  "$form.FormBorderStyle = 'FixedDialog'",
  "$form.MinimizeBox = $false",
  "$form.MaximizeBox = $false",
  "$form.AutoSize = $true",
  "$form.AutoSizeMode = 'GrowAndShrink'",
  "$flow = New-Object System.Windows.Forms.FlowLayoutPanel",
  "$flow.FlowDirection = 'TopDown'",
  "$flow.AutoSize = $true",
  "$flow.Padding = New-Object System.Windows.Forms.Padding(14)",
  "$label = New-Object System.Windows.Forms.Label",
  "$label.Text = [string]$data.text",
  "$label.AutoSize = $true",
  "$label.MaximumSize = New-Object System.Drawing.Size(440, 0)",
  "$label.Margin = New-Object System.Windows.Forms.Padding(0, 0, 0, 14)",
  "$flow.Controls.Add($label)",
  "$row = New-Object System.Windows.Forms.FlowLayoutPanel",
  "$row.FlowDirection = 'LeftToRight'",
  "$row.AutoSize = $true",
  "$index = 0",
  "foreach ($caption in @($data.buttons)) {",
  "  $button = New-Object System.Windows.Forms.Button",
  "  $button.Text = [string]$caption",
  "  $button.AutoSize = $true",
  "  $button.Tag = $index",
  "  $button.Add_Click({ $script:chosen = [int]$this.Tag; $this.FindForm().Close() })",
  "  $row.Controls.Add($button)",
  "  $index = $index + 1",
  "}",
  "$flow.Controls.Add($row)",
  "$form.Controls.Add($flow)",
  "$timer = New-Object System.Windows.Forms.Timer",
  "$timer.Interval = [int]$data.timeoutSeconds * 1000",
  "$timer.Add_Tick({ $script:timedOut = $true; $form.Close() })",
  "$form.Add_Shown({ $form.Activate(); $timer.Start() })",
  "[void]$form.ShowDialog()",
  "$timer.Dispose()",
  "if ($script:chosen -ge 0) { Write-Output ('ANSWER ' + $script:chosen) }",
  "elseif ($script:timedOut) { Write-Output 'TIMEOUT' }",
  "else { Write-Output 'DISMISSED' }",
].join("\n");

/** `powershell.exe` takes `-EncodedCommand` as base64 of the script in UTF-16LE: the script stays out of the quoting. */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

/** Arguments of `powershell.exe` that run a fixed script and leave standard input to it. */
export function powerShellArgs(script: string): readonly string[] {
  return [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-EncodedCommand",
    encodePowerShell(script),
  ];
}
