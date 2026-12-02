; FileUpdate NSIS 自定义脚本
; 安装时注册右键菜单，并自动安装/启动 Windows 服务。

!macro InstallFileUpdateService
  IfFileExists "$INSTDIR\resources\engine\service\install-service.ps1" 0 service_install_done
    DetailPrint "安装 FileUpdateService ..."
    nsExec::ExecToLog 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\resources\engine\service\install-service.ps1"'
    Pop $0
    DetailPrint "FileUpdateService 安装结果：$0"
  service_install_done:
!macroend

!macro UninstallFileUpdateService
  IfFileExists "$INSTDIR\resources\engine\service\uninstall-service.ps1" 0 service_uninstall_done
    DetailPrint "卸载 FileUpdateService ..."
    nsExec::ExecToLog 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\resources\engine\service\uninstall-service.ps1"'
    Pop $0
    DetailPrint "FileUpdateService 卸载结果：$0"
  service_uninstall_done:
!macroend

!macro customInstall
  ; 只改本项目的 FileUpdate 菜单；Java/旧版 FileUpdateDownload 菜单保持不动。
  WriteRegStr HKCU "Software\Classes\Directory\shell\FileUpdate" "" "FileUpdate"
  WriteRegStr HKCU "Software\Classes\Directory\shell\FileUpdate" "Icon" "$INSTDIR\FileUpdate.exe,0"
  WriteRegStr HKCU "Software\Classes\Directory\shell\FileUpdate\command" "" '"$INSTDIR\FileUpdate.exe" --inplace "%1"'
  WriteRegStr HKCU "Software\Classes\*\shell\FileUpdate" "" "FileUpdate"
  WriteRegStr HKCU "Software\Classes\*\shell\FileUpdate" "Icon" "$INSTDIR\FileUpdate.exe,0"
  WriteRegStr HKCU "Software\Classes\*\shell\FileUpdate\command" "" '"$INSTDIR\FileUpdate.exe" --inplace "%1"'
  !insertmacro InstallFileUpdateService
  ; nsExec 启动的服务可能继承安装器 Job，安装器退出时被一起结束；
  ; 用独立 Shell 再启动一次，保证安装完成后服务保持运行。
  IfFileExists "$INSTDIR\FileUpdate.exe" 0 service_start_done
    ExecShell "open" "cmd.exe" "/c sc start FileUpdateService" SW_HIDE
  service_start_done:
!macroend

!macro customUnInstall
  !insertmacro UninstallFileUpdateService
  DeleteRegKey HKCU "Software\Classes\Directory\shell\FileUpdate"
  DeleteRegKey HKCU "Software\Classes\*\shell\FileUpdate"
!macroend
