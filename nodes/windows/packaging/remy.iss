; Remy for Windows: a per-user install (no UAC prompt, nothing outside this Windows user's profile).
; Built by packaging\build.ps1, which passes AppVersion, SourceDir, ModelDir, ModelName and BrandDir (the icon and
; wizard images packaging\brand_assets.py draws from the mark).

#ifndef BrandDir
  #error Run packaging\build.ps1, which sets AppVersion, SourceDir, ModelDir, ModelName and BrandDir.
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
WizardStyle=modern dynamic
SetupIconFile={#BrandDir}\remy.ico
WizardImageFile={#BrandDir}\wizard-100.png,{#BrandDir}\wizard-150.png,{#BrandDir}\wizard-200.png
WizardImageFileDynamicDark={#BrandDir}\wizard-100-dark.png,{#BrandDir}\wizard-150-dark.png,{#BrandDir}\wizard-200-dark.png
WizardSmallImageFile={#BrandDir}\wizard-small-100.png,{#BrandDir}\wizard-small-150.png,{#BrandDir}\wizard-small-200.png
WizardSmallImageFileDynamicDark={#BrandDir}\wizard-small-100-dark.png,{#BrandDir}\wizard-small-150-dark.png,{#BrandDir}\wizard-small-200-dark.png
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
Source: "{#ModelDir}\*"; DestDir: "{app}\vosk\{#ModelName}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{userprograms}\Remy"; Filename: "{app}\Remy.exe"; Parameters: "-I -B -m remy_windows app"; WorkingDir: "{app}"

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "Remy"; ValueData: """{app}\Remy.exe"" -I -B -m remy_windows app --startup"; Tasks: autostart; Flags: uninsdeletevalue

[Run]
Filename: "{app}\Remy.exe"; Parameters: "-I -B -m remy_windows app"; WorkingDir: "{app}"; Description: "Open Remy"; Flags: postinstall nowait skipifsilent

[UninstallRun]
; Stops Remy and forgets this install's tokens (one per brain), TPM keys and open-at-sign-in entry.
Filename: "{app}\python.exe"; Parameters: "-I -B -m remy_windows uninstall-cleanup"; WorkingDir: "{app}"; Flags: runhidden waituntilterminated; RunOnceId: "RemyCleanup"
