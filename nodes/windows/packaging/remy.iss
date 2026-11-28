; Remy for Windows: a per-user install (no UAC prompt, nothing outside this Windows user's profile).
; Built by packaging\build.ps1, which passes AppVersion, SourceDir, ModelDir and ModelName.

#ifndef AppVersion
  #error Run packaging\build.ps1, which sets AppVersion, SourceDir, ModelDir and ModelName.
#endif

[Setup]
AppId={{6B0E3C2A-8D4F-4E1B-9A57-2F3C8D1E7B40}
AppName=Remy
AppVersion={#AppVersion}
AppVerName=Remy {#AppVersion}
AppPublisher=Remy
VersionInfoVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\Remy
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.19041
OutputBaseFilename=RemySetup-{#AppVersion}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName=Remy
UninstallDisplayIcon={app}\Remy.exe
CloseApplications=force
RestartApplications=no
SetupLogging=yes

[Tasks]
Name: "autostart"; Description: "Open Remy when I sign in to Windows"

[InstallDelete]
; An upgrade replaces the whole runtime, so no file from an older version is left behind.
Type: filesandordirs; Name: "{app}\Lib"
Type: filesandordirs; Name: "{app}\remy_windows"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion
Source: "{#ModelDir}\*"; DestDir: "{localappdata}\Remy\vosk\{#ModelName}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{userprograms}\Remy"; Filename: "{app}\Remy.exe"; Parameters: "-I -m remy_windows app"; WorkingDir: "{app}"

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "Remy"; ValueData: """{app}\Remy.exe"" -I -m remy_windows app --startup"; Tasks: autostart; Flags: uninsdeletevalue

[Run]
Filename: "{app}\Remy.exe"; Parameters: "-I -m remy_windows app"; WorkingDir: "{app}"; Description: "Open Remy"; Flags: postinstall nowait skipifsilent

[UninstallRun]
; Stops Remy and forgets this install's tokens (one per brain), TPM keys and open-at-sign-in entry.
Filename: "{app}\python.exe"; Parameters: "-I -m remy_windows uninstall-cleanup"; WorkingDir: "{app}"; Flags: runhidden waituntilterminated; RunOnceId: "RemyCleanup"

[UninstallDelete]
Type: filesandordirs; Name: "{app}"
Type: filesandordirs; Name: "{localappdata}\Remy\vosk"
