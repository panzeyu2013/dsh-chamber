; design 21 M4 / C19 + design 23 §4: Windows Electron install/uninstall
; cleanup. Electron's setLoginItemSettings writes the Run value under the
; AppUserModelId (com.dshchamber.desktop); older builds also wrote the product
; name and the workspace-scoped fallback. Packaged main registers the
; dsh-chamber protocol at runtime (app.setAsDefaultProtocolClient) in
; HKCU\Software\Classes, and Electron 44's toast activator writes
; HKCU\Software\Classes\CLSID\<fixed toast CLSID>\LocalServer32. The
; uninstaller removes all of these outside the in-place update path.
;
; The fixed toast CLSID below is the same literal as
; WINDOWS_TOAST_ACTIVATOR_CLSID in electron/electron-edges.ts; main.ts calls
; app.setToastActivatorCLSID() with it before the first notification. The
; installer pre-registers the CLSID at the installed exe path and recreates
; the Start Menu shortcut without any stale toast-CLSID property (Electron 44
; EnsureShortcut rewrites it on the first notification with the fixed CLSID
; and working directory at the same path).
;
; electron-builder NSIS build.nsis.include — the macro bodies below are
; invoked only when the packaged installer defines them; an unknown name here
; is inert, so this file is safe for both stable and beta channel builds.
; (Verified at packaging time on the Windows build leg — M0.5 实证项.)

!include "LogicLib.nsh"

!ifndef DSH_CHAMBER_TOAST_ACTIVATOR_CLSID
  !define DSH_CHAMBER_TOAST_ACTIVATOR_CLSID "{8F6C2A3E-4B1D-4F5A-9C7E-2D6B8A1F0C3E}"
!endif

!macro customInstall
  ; Fixed toast activator COM registration (Electron 44 uses the same
  ; HKCU\Software\Classes\CLSID\<clsid>\LocalServer32 shape). Writing it
  ; here keeps the registration on the installed exe path from install time
  ; and after an update moved the install directory.
  WriteRegStr HKCU "Software\Classes\CLSID\${DSH_CHAMBER_TOAST_ACTIVATOR_CLSID}" "" "Electron Notification Activator"
  WriteRegDWORD HKCU "Software\Classes\CLSID\${DSH_CHAMBER_TOAST_ACTIVATOR_CLSID}" "CustomActivator" 1
  WriteRegStr HKCU "Software\Classes\CLSID\${DSH_CHAMBER_TOAST_ACTIVATOR_CLSID}\LocalServer32" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ; Register the dsh-chamber protocol up front so deep links work before the
  ; first packaged launch (main also idempotently refreshes it via
  ; app.setAsDefaultProtocolClient; the uninstaller removes the same key).
  WriteRegStr HKCU "Software\Classes\dsh-chamber" "" "URL:DSH Chamber Protocol"
  WriteRegStr HKCU "Software\Classes\dsh-chamber" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\dsh-chamber\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
  ; Recreate the Start Menu shortcut (same path as Electron GetApplicationName
  ; -> PE ProductName dsh-chamber-electron). Recreating clears a stale
  ; AppUserModel_ToastActivatorCLSID property written by an older Electron run
  ; (Electron 44 would otherwise adopt that stored CLSID over the fixed one).
  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    ${If} $newStartMenuLink != ""
      Delete "$newStartMenuLink"
      CreateShortCut "$newStartMenuLink" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
    ${EndIf}
  !endif
!macroend

!macro customUnInstall
  ; An in-place update runs the old uninstaller with ${isUpdated}; the new
  ; install owns these per-user entries, so removing them mid-update would
  ; silently disable auto-start and break the protocol handler.
  ${If} ${isUpdated}
    Goto dshChamberUninstallCleanupDone
  ${EndIf}
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "dsh-chamber"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "@dsh-chamber/desktop"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "com.dshchamber.desktop"
  DeleteRegKey HKCU "Software\Classes\dsh-chamber"
  DeleteRegKey HKCU "Software\Classes\CLSID\${DSH_CHAMBER_TOAST_ACTIVATOR_CLSID}"
dshChamberUninstallCleanupDone:
!macroend
