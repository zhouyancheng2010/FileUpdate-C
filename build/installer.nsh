; FileUpdate NSIS 自定义脚本（1.0.23 安装/升级/卸载策略）
; 策略文档：docs/安装与卸载安全策略.md
;
; 覆盖的能力：
;   1. 覆盖安装/静默升级：解压新文件前停止 FileUpdateService 与占用进程，并校验
;      服务确实已停止（失败则中止安装，绝不带着被占用的 app.asar 继续复制）。
;   2. 覆盖安装：把旧 data 目录复制到安装根同级备份（旧版卸载器会删除 data），
;      由新的 install-service.ps1 在文件复制完成后补回缺失项。
;   3. 卸载：默认保留 <安装根>\data；只有显式 --delete-app-data 才删除。
;   4. 覆盖安装时旧卸载器以 --updated 调用：只停服务，不删数据/证书/注册表。
;   5. 静默卸载（/S）缺少管理员权限时用 UAC 插件以同一命令行重新提升，并把子进程
;      退出码原样返回；不会再出现“退出码 0 但什么都没卸载”的假成功。
;   6. 右键菜单：per-machine 安装写 HKLM（所有用户可见、卸载可清），并清理 1.0.22
;      写入当前用户 HKCU 的旧菜单。
;
; 注意：electron-builder 会在 !include installer.nsi 之前 include 本文件，
; 因此这里只定义宏/常量，不写顶层可执行语句。

!define FILEUPDATE_SERVICE_NAME "FileUpdateService"
!define FILEUPDATE_SERVICE_SCRIPT_DIR "resources\engine\service"
!define FILEUPDATE_UPGRADE_BACKUP_NAME "FileUpdate-upgrade-backup"

; ---------------------------------------------------------------------------
; 停止服务 + 结束占用安装目录的进程 + 校验结果
;
; 1.0.23 P1：覆盖升级后 resources\app.asar 仍是旧版本，根因是服务/桌面进程仍占用
; 文件（MSI 只能返回 3010 交给重启替换）。所以这里不再“发一条 sc stop 就继续”，
; 而是停止 -> 结束进程 -> 用 sc query 校验，失败则中止安装。
;
; 优先调用随包脚本（1.0.23+ 支持 -RequireStopped，会精确结束安装根下的 javaw）；
; 1.0.22 及更早的脚本不支持该参数，PowerShell 返回非 0，这里回退到 sc/taskkill 重试。
; ---------------------------------------------------------------------------
!macro FileUpdateStopServiceAndProcesses
  DetailPrint "停止 ${FILEUPDATE_SERVICE_NAME} 与相关进程 ..."
  StrCpy $R6 0
  ${If} ${FileExists} "$INSTDIR\${FILEUPDATE_SERVICE_SCRIPT_DIR}\uninstall-service.ps1"
    nsExec::ExecToLog 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\${FILEUPDATE_SERVICE_SCRIPT_DIR}\uninstall-service.ps1" -Upgrade -RequireStopped'
    Pop $0
    DetailPrint "停止服务脚本返回：$0"
    ${If} $0 == 0
      StrCpy $R6 1
    ${EndIf}
  ${EndIf}

  ${If} $R6 != 1
    DetailPrint "回退到 sc stop / taskkill 重试 ..."
    nsExec::ExecToLog 'sc.exe stop ${FILEUPDATE_SERVICE_NAME}'
    Pop $0
    nsExec::ExecToLog 'taskkill.exe /F /IM FileUpdate.exe /T'
    Pop $0
    nsExec::ExecToLog 'taskkill.exe /F /IM FileUpdateCore.exe /T'
    Pop $0
    Sleep 2500
    nsExec::ExecToLog 'sc.exe stop ${FILEUPDATE_SERVICE_NAME}'
    Pop $0
    nsExec::ExecToLog 'taskkill.exe /F /IM FileUpdate.exe /T'
    Pop $0
    Sleep 2500
  ${EndIf}

  ; 校验：服务必须不存在或确实是 STOPPED，否则中止（SetErrorLevel + Quit 不返回 0）。
  nsExec::ExecToLog 'cmd.exe /c sc query ${FILEUPDATE_SERVICE_NAME} | findstr.exe /I /C:"STOPPED" >nul 2>nul'
  Pop $0
  ${If} $0 != 0
    nsExec::ExecToLog 'cmd.exe /c sc query ${FILEUPDATE_SERVICE_NAME} >nul 2>nul'
    Pop $0
    ${If} $0 == 0
      DetailPrint "${FILEUPDATE_SERVICE_NAME} 仍在运行，已中止以避免覆盖损坏文件"
      ${IfNot} ${Silent}
        MessageBox MB_ICONSTOP|MB_OK "${FILEUPDATE_SERVICE_NAME} 无法停止。$\r$\n请先在“服务”管理器中停止该服务后重试安装/卸载。"
      ${EndIf}
      SetErrorLevel 3
      Quit
    ${EndIf}
  ${EndIf}
!macroend

; ---------------------------------------------------------------------------
; 覆盖安装：旧版 uninstall-service.ps1 会删除 <安装根>\data。先复制到安装根同级
; 目录（FileUpdate-upgrade-backup），由新的 install-service.ps1 在文件复制完成后
; 恢复；备份失败则中止安装，避免丢数据。
; ---------------------------------------------------------------------------
!macro FileUpdateBackupDataForUpgrade
  ReadRegStr $R9 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $R9 != ""
  ${AndIf} ${FileExists} "$INSTDIR\data\config.json"
    DetailPrint "备份现有数据目录（升级保护） ..."
    StrCpy $R8 "$INSTDIR\..\${FILEUPDATE_UPGRADE_BACKUP_NAME}"
    RMDir /r "$R8"
    ; /XJ 不跟随 junction（与 ACL/数据策略一致：不越过重解析点复制数据）
    nsExec::ExecToLog 'robocopy "$INSTDIR\data" "$R8" /E /COPY:DAT /DCOPY:DAT /R:1 /W:1 /XJ /NFL /NDL /NJH /NJS /NP'
    Pop $R7
    ${If} $R7 >= 8
      DetailPrint "数据目录备份失败（robocopy 退出码 $R7），已中止安装以避免丢失数据"
      ${IfNot} ${Silent}
        MessageBox MB_ICONSTOP|MB_OK "备份现有数据目录失败（robocopy $R7）。$\r$\n为避免升级丢失配置/历史/断点，安装已中止。"
      ${EndIf}
      SetErrorLevel 3
      Quit
    ${EndIf}
    DetailPrint "数据目录已备份到：$R8"
  ${EndIf}
!macroend

; 覆盖安装：在 UI/解压之前执行。停止服务并备份数据。
!macro customInit
  ; 默认安装目录改为 D:\Program Files\FileUpdate（与 MSI 一致）。
  ; multiUser.nsh 已先把 $INSTDIR 设为 $PROGRAMFILES64\<APP_FILENAME>；
  ; 只有仍是这个默认值时才改写，/D=... 或已有安装目录保持不变。
  ${If} $INSTDIR == "$PROGRAMFILES64\${APP_FILENAME}"
    StrCpy $INSTDIR "D:\Program Files\FileUpdate"
  ${EndIf}
  !insertmacro FileUpdateStopServiceAndProcesses
  !insertmacro FileUpdateBackupDataForUpgrade
!macroend

; ---------------------------------------------------------------------------
; 替换 electron-builder 默认的“应用正在运行”检查（CHECK_APP_RUNNING 会优先使用
; 本宏）。默认实现在静默卸载时用当前（可能非管理员）令牌去结束 SYSTEM 权限的
; javaw，失败后只弹一个 /SD IDCANCEL 的对话框并 Quit，退出码仍是 0 —— 这正是
; 1.0.23 P1“/S 卸载 0 退出但零卸载”的直接原因。这里：
;   1. 卸载器非管理员时先用 UAC 插件以同一命令行重新提升（/S、/allusers 原样保留，
;      不额外加 _?=，否则卸载器无法删除自身和安装目录）；
;   2. 提升后结束 FileUpdate/FileUpdateCore 与本安装根下的 javaw；
;   3. 校验结果，仍有残留则返回非 0，绝不“0 退出但不卸载”。
; ---------------------------------------------------------------------------
!macro customCheckAppRunning
  !ifdef BUILD_UNINSTALLER
    ${IfNot} ${UAC_IsAdmin}
      DetailPrint "静默卸载需要管理员权限，正在请求提升 ..."
      ShowWindow $HWNDPARENT ${SW_HIDE}
      !insertmacro UAC_RunElevated
      ${If} $0 == 0
        ${If} $1 == 1
          ; 外层实例：子进程（已提升）执行完才返回，退出码原样传回调用方
          SetErrorLevel $2
          Quit
        ${EndIf}
      ${ElseIf} $0 == 1223
        DetailPrint "用户取消了管理员权限请求，卸载未执行"
        SetErrorLevel 2
        Quit
      ${Else}
        DetailPrint "无法提升到管理员权限（错误 $0），卸载未执行"
        SetErrorLevel 2
        Quit
      ${EndIf}
    ${EndIf}
  !endif

  ; un.onInit 里的 $INSTDIR 还是编译期默认值，先从注册表同步真实安装目录，
  ; 保证按路径结束进程时不会漏掉自定义安装目录。
  ReadRegStr $R9 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $R9 == ""
    ReadRegStr $R9 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${EndIf}
  ${If} $R9 != ""
    ${If} ${FileExists} "$R9\FileUpdate.exe"
      StrCpy $INSTDIR $R9
    ${EndIf}
  ${EndIf}

  !insertmacro FileUpdateStopServiceAndProcesses
!macroend

; 右键菜单：per-machine 写 HKLM；per-user（本项目默认不会走）写 HKCU。
!macro FileUpdateWriteContextMenu ROOT_KEY
  WriteRegStr ${ROOT_KEY} "Software\Classes\Directory\shell\FileUpdate" "" "FileUpdate"
  WriteRegStr ${ROOT_KEY} "Software\Classes\Directory\shell\FileUpdate" "Icon" "$INSTDIR\FileUpdate.exe,0"
  WriteRegStr ${ROOT_KEY} "Software\Classes\Directory\shell\FileUpdate\command" "" '"$INSTDIR\FileUpdate.exe" --inplace "%1"'
  WriteRegStr ${ROOT_KEY} "Software\Classes\*\shell\FileUpdate" "" "FileUpdate"
  WriteRegStr ${ROOT_KEY} "Software\Classes\*\shell\FileUpdate" "Icon" "$INSTDIR\FileUpdate.exe,0"
  WriteRegStr ${ROOT_KEY} "Software\Classes\*\shell\FileUpdate\command" "" '"$INSTDIR\FileUpdate.exe" --inplace "%1"'
!macroend

!macro customInstall
  !ifdef INSTALL_MODE_PER_ALL_USERS
    !insertmacro FileUpdateWriteContextMenu HKLM
    ; 迁移：清掉 1.0.22 写在安装者 HKCU 下的旧菜单（其他用户的由卸载脚本按 HKU 清理）
    DeleteRegKey HKCU "Software\Classes\Directory\shell\FileUpdate"
    DeleteRegKey HKCU "Software\Classes\*\shell\FileUpdate"
  !else
    !insertmacro FileUpdateWriteContextMenu HKCU
  !endif

  ; 安装/重建服务，并完成 data/ACL/证书/版本一致性自检
  ; （脚本内部默认不导入自签名证书；-ExpectedVersion 用于校验运行版本）。
  DetailPrint "安装 ${FILEUPDATE_SERVICE_NAME} ..."
  nsExec::ExecToLog 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\${FILEUPDATE_SERVICE_SCRIPT_DIR}\install-service.ps1" -ExpectedVersion "${VERSION}"'
  Pop $0
  DetailPrint "${FILEUPDATE_SERVICE_NAME} 安装结果：$0"
  ${If} $0 != 0
    DetailPrint "服务安装/自检未通过（退出码 $0），详见 $INSTDIR\data\logs\install.log"
    ${IfNot} ${Silent}
      MessageBox MB_ICONEXCLAMATION|MB_OK "FileUpdateService 安装/自检未通过（退出码 $0）。$\r$\n请查看安装目录 data\logs\install.log，或联系管理员。"
    ${Else}
      ; 静默安装不能“假成功”：让调用方拿到非 0
      SetErrorLevel 4
    ${EndIf}
  ${EndIf}

  ; nsExec 启动的服务可能继承安装器 Job，安装器退出时被一起结束；
  ; 用独立 Shell 再启动一次，保证安装完成后服务保持运行。
  IfFileExists "$INSTDIR\FileUpdate.exe" 0 service_start_done
    ExecShell "open" "cmd.exe" "/c sc start ${FILEUPDATE_SERVICE_NAME}" SW_HIDE
  service_start_done:
!macroend

; 卸载初始化：提升已经在 customCheckAppRunning 里完成（electron-builder 的
; un.onInit 先 call un.checkAppRunning 再 insertmacro customUnInit），这里只做留痕，
; 便于安装日志排查“到底有没有提权”。
!macro customUnInit
  ${If} ${Silent}
    DetailPrint "静默卸载：停止服务与占用进程已在 customCheckAppRunning 中完成（必要时已 UAC 提升）"
  ${EndIf}
!macroend

!macro customUnInstall
  DetailPrint "卸载 ${FILEUPDATE_SERVICE_NAME} ..."
  ; 覆盖安装时旧卸载器由新安装器以 --updated 调用：只停服务，保留数据/证书。
  ${If} ${isUpdated}
    StrCpy $R8 " -Upgrade"
  ${Else}
    StrCpy $R8 ""
    ${GetParameters} $R9
    ${GetOptions} $R9 "--delete-app-data" $R7
    ${IfNot} ${Errors}
      StrCpy $R8 " -PurgeData"
    ${EndIf}
  ${EndIf}
  nsExec::ExecToLog 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\${FILEUPDATE_SERVICE_SCRIPT_DIR}\uninstall-service.ps1"$R8'
  Pop $0
  DetailPrint "${FILEUPDATE_SERVICE_NAME} 卸载结果：$0"
  ${If} $0 != 0
    DetailPrint "卸载脚本返回非 0（$0），详见 %ProgramData%\FileUpdate\logs\uninstall-*.log"
    SetErrorLevel $0
  ${EndIf}

  ; 菜单注册项：HKLM（1.0.23 per-machine）与 HKCU（1.0.22 及以前）都清；
  ; 其他用户已加载配置单元里的残留由 uninstall-service.ps1 按 HKU 清理。
  !ifdef INSTALL_MODE_PER_ALL_USERS
    DeleteRegKey HKLM "Software\Classes\Directory\shell\FileUpdate"
    DeleteRegKey HKLM "Software\Classes\*\shell\FileUpdate"
  !endif
  DeleteRegKey HKCU "Software\Classes\Directory\shell\FileUpdate"
  DeleteRegKey HKCU "Software\Classes\*\shell\FileUpdate"
!macroend

; 卸载/升级时删除程序文件，但保留 <安装根>\data（除非 --delete-app-data 已让脚本删除）。
; 不直接 RMDir /r $INSTDIR，避免把用户配置/历史一起删掉。
!macro customRemoveFiles
  DetailPrint "删除程序文件（保留数据目录） ..."
  RMDir /r "$INSTDIR\${FILEUPDATE_SERVICE_SCRIPT_DIR}"
  RMDir /r "$INSTDIR\resources"
  RMDir /r "$INSTDIR\locales"
  Delete "$INSTDIR\*.*"
  RMDir "$INSTDIR"
  ${If} ${FileExists} "$INSTDIR\data\config.json"
    DetailPrint "数据目录已保留（deleteAppDataOnUninstall=false）：$INSTDIR\data"
  ${EndIf}
!macroend
