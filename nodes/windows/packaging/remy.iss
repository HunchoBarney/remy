; Remy for Windows: a per-user install (no UAC prompt, nothing outside this Windows user's profile).
; Built by packaging\build.ps1, which passes the source, version, channel and artwork.

#if !Defined(BrandDir) || !Defined(BuildChannel) || !Defined(BuildCommit) || !Defined(InstallerBase)
  #error Run packaging\build.ps1 to set the installer inputs.
#endif

#define RemyAppId "6B0E3C2A-8D4F-4E1B-9A57-2F3C8D1E7B40"

[Setup]
AppId={{{#RemyAppId}}
AppName=Remy
AppVersion={#AppVersion}
AppVerName=Remy {#AppVersion}
AppPublisher=Remy
VersionInfoVersion={#AppVersion}
VersionInfoProductTextVersion={#BuildChannel}:{#BuildCommit}
DefaultDirName={localappdata}\Programs\Remy
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.19041
OutputBaseFilename={#InstallerBase}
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
#ifdef TrustedSigning
SignTool=remy-trusted-signing
SignedUninstaller=yes
SetupMutex=Local\RemyWindowsSetup
#endif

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

#ifdef TrustedSigning
[Code]
const
  UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{{#RemyAppId}}_is1';
  Synchronize = $00100000;
  EventModifyState = $0002;
  WaitObject0 = 0;

var
  RelaunchAfterUpdate, UpdateSucceeded: Boolean;

function OpenProcess(Access: Cardinal; Inherit: BOOL; ProcessId: Cardinal): THandle;
  external 'OpenProcess@kernel32.dll stdcall';
function OpenEvent(Access: Cardinal; Inherit: BOOL; Name: String): THandle;
  external 'OpenEventW@kernel32.dll stdcall';
function SetEvent(Handle: THandle): BOOL;
  external 'SetEvent@kernel32.dll stdcall';
function WaitForSingleObject(Handle: THandle; Milliseconds: Cardinal): Cardinal;
  external 'WaitForSingleObject@kernel32.dll stdcall';
function CloseHandle(Handle: THandle): BOOL;
  external 'CloseHandle@kernel32.dll stdcall';

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Param, Installed: String;
  Pid: Integer;
  Process, Ready: THandle;
  Exited, Accepted: Boolean;
  InstalledVersion, SetupVersion: Int64;
begin
  Result := '';
  Param := ExpandConstant('{param:REMYUPDATEPID|}');
  if Param = '' then
    Exit;
  Pid := StrToIntDef(Param, 0);
  if not WizardSilent or (Pid <= 0) then
  begin
    Result := 'Invalid Remy update handoff.';
    Exit;
  end;
  if not RegQueryStringValue(HKCU, UninstallKey, 'DisplayVersion', Installed) or
     not StrToVersion(Installed, InstalledVersion) or not StrToVersion('{#AppVersion}', SetupVersion) or
     (ComparePackedVersion(SetupVersion, InstalledVersion) <= 0) then
  begin
    Result := 'This installer is not newer than the installed Remy.';
    Exit;
  end;
  Process := OpenProcess(Synchronize, False, Pid);
  if Process = 0 then
  begin
    Result := 'Could not open the running Remy process.';
    Exit;
  end;
  Ready := OpenEvent(EventModifyState, False, ExpandConstant('{param:REMYUPDATEEVENT|}'));
  Accepted := False;
  if Ready <> 0 then
  begin
    Accepted := SetEvent(Ready);
    CloseHandle(Ready);
  end;
  Exited := Accepted and (WaitForSingleObject(Process, 30000) = WaitObject0);
  CloseHandle(Process);
  if Exited then
    RelaunchAfterUpdate := True
  else
    Result := 'Remy did not complete the update handoff.';
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssDone then
    UpdateSucceeded := True;
end;

procedure DeinitializeSetup;
var
  Args: String;
  ErrorCode: Integer;
begin
  if not RelaunchAfterUpdate then
    Exit;
  Args := '-I -B -m remy_windows app';
  if not UpdateSucceeded then
  begin
    Log('Silent Remy update did not complete. Relaunching in notify-only mode.');
    Args := Args + ' --update-failed';
  end;
  if not Exec(AddBackslash(WizardDirValue) + 'Remy.exe', Args, WizardDirValue, SW_SHOWNORMAL,
              ewNoWait, ErrorCode) then
    Log('Could not relaunch Remy after the update. Windows error ' + IntToStr(ErrorCode));
end;
#endif
