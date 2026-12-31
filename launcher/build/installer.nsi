; Single-pass NSIS installer script for 야르포섭 런처 (Yarposeop Launcher)
; Compiles installer + uninstaller directly in one pass via makensis.exe,
; creates Desktop shortcut and Windows Start Menu (All Apps) entry with branded 야르포섭 icon.

Var newStartMenuLink
Var oldStartMenuLink
Var newDesktopLink
Var oldDesktopLink
Var oldShortcutName
Var oldMenuDirectory
Var appExe
Var launchLink

!include "common.nsh"
!include "MUI2.nsh"
!include "multiUser.nsh"
!include "allowOnlyOneInstallerInstance.nsh"

RequestExecutionLevel user

!include "assistedInstaller.nsh"
!insertmacro addLangs

Function .onInit
  Call setInstallSectionSpaceRequired
  SetOutPath $INSTDIR
  ${LogSet} on

  !insertmacro check64BitAndSetRegView
  !insertmacro ALLOW_ONLY_ONE_INSTALLER_INSTANCE
  !insertmacro initMultiUser
FunctionEnd

!include "installUtil.nsh"
!include "installer.nsh"

Section "install" INSTALL_SECTION_ID
  InitPluginsDir
  ${IfNot} ${Silent}
    SetDetailsPrint none
  ${endif}

  StrCpy $appExe "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  !insertmacro setLinkVars
  !insertmacro CHECK_APP_RUNNING

  Var /GLOBAL keepShortcuts
  StrCpy $keepShortcuts "false"

  !insertmacro uninstallOldVersion SHELL_CONTEXT
  !insertmacro handleUninstallResult SHELL_CONTEXT

  SetOutPath $INSTDIR

  ; Extract compressed 7z Electron application payload
  !insertmacro extractEmbeddedAppPackage

  ; Write standard NSIS uninstaller directly in one pass
  WriteUninstaller "$INSTDIR\${UNINSTALL_FILENAME}"

  ; Embed branded 야르포섭 icon.ico inside install directory
  File "/oname=$INSTDIR\yarposeop-icon.ico" "${MUI_ICON}"

  ; Register Installed Apps (Add/Remove Programs) entry
  !insertmacro registryAddInstallInfo
  WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "DisplayIcon" "$INSTDIR\yarposeop-icon.ico"

  ; Create Windows Start Menu (All Apps) & Desktop shortcuts with branded 야르포섭 icon
  !insertmacro addStartMenuLink $keepShortcuts
  !insertmacro addDesktopLink $keepShortcuts

  CreateShortCut "$newStartMenuLink" "$appExe" "" "$INSTDIR\yarposeop-icon.ico" 0 "" "" "${APP_DESCRIPTION}"
  WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"

  CreateShortCut "$newDesktopLink" "$appExe" "" "$INSTDIR\yarposeop-icon.ico" 0 "" "" "${APP_DESCRIPTION}"
  WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"

  ${if} ${FileExists} "$newStartMenuLink"
    StrCpy $launchLink "$newStartMenuLink"
  ${else}
    StrCpy $launchLink "$appExe"
  ${endIf}
SectionEnd

Function setInstallSectionSpaceRequired
  !insertmacro setSpaceRequired ${INSTALL_SECTION_ID}
FunctionEnd

Function un.onInit
  !insertmacro check64BitAndSetRegView
  !insertmacro initMultiUser
FunctionEnd

Section "Uninstall"
  SetShellVarContext current
  Delete "$SMPROGRAMS\${SHORTCUT_NAME}.lnk"
  Delete "$DESKTOP\${SHORTCUT_NAME}.lnk"
  DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}"
  DeleteRegKey SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}"
  RMDir /r "$INSTDIR"
SectionEnd
