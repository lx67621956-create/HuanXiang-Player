; ============================================================
; 幻响影音 · NSIS 安装脚本扩展
; 作用：安装/卸载时注册文件关联；卸载时恢复安装前的默认关联
; ============================================================
!include LogicLib.nsh

; 固定为当前用户安装：跳过「为谁安装」选择页，避免同一台机器出现
; 用户级与全机级两份安装。卸载器不强制，仍能识别旧的全机安装。
!macro customInstallMode
  !ifndef BUILD_UNINSTALLER
    StrCpy $isForceCurrentInstall "1"
  !endif
!macroend

!macro customInstall
  ; ---------- 写入 ProgID ----------
  WriteRegStr HKCU "Software\Classes\HuanXiangPlayer" "" "HuanXiang Media File"
  WriteRegStr HKCU "Software\Classes\HuanXiangPlayer\DefaultIcon" "" '"$INSTDIR\HuanXiang Player.exe",0'
  WriteRegStr HKCU "Software\Classes\HuanXiangPlayer\shell\open\command" "" '"$INSTDIR\HuanXiang Player.exe" "%1"'

  ; ---------- 注册为可选播放器（Windows 默认应用列表可见）----------
  WriteRegStr HKCU "Software\HuanXiangPlayer\Capabilities" "" "HuanXiang Player"
  WriteRegStr HKCU "Software\HuanXiangPlayer\Capabilities" "ApplicationName" "幻响影音"
  WriteRegStr HKCU "Software\HuanXiangPlayer\Capabilities" "ApplicationDescription" "高性能本地媒体播放器"
  WriteRegStr HKCU "Software\HuanXiangPlayer\Capabilities" "ApplicationIcon" '"$INSTDIR\HuanXiang Player.exe",0'
  WriteRegStr HKCU "Software\RegisteredApplications" "HuanXiangPlayer" "Software\HuanXiangPlayer\Capabilities"

  ; ---------- Applications 注册：默认应用/打开方式列表可见 ----------
  WriteRegStr HKCU "Software\Classes\Applications\HuanXiang Player.exe" "FriendlyAppName" "幻响影音"
  WriteRegStr HKCU "Software\Classes\Applications\HuanXiang Player.exe\shell\open\command" "" '"$INSTDIR\HuanXiang Player.exe" "%1"'
  WriteRegStr HKCU "Software\Classes\Applications\HuanXiang Player.exe\DefaultIcon" "" '"$INSTDIR\HuanXiang Player.exe",0'
  WriteRegStr HKCU "Software\Classes\Applications\HuanXiang Player.exe\SupportedTypes" "" "*"

  ; ---------- 关联扩展名 ----------
  !insertmacro ASSOC_EXT "mp4"
  !insertmacro ASSOC_EXT "mkv"
  !insertmacro ASSOC_EXT "avi"
  !insertmacro ASSOC_EXT "mov"
  !insertmacro ASSOC_EXT "wmv"
  !insertmacro ASSOC_EXT "flv"
  !insertmacro ASSOC_EXT "webm"
  !insertmacro ASSOC_EXT "ts"
  !insertmacro ASSOC_EXT "m2ts"
  !insertmacro ASSOC_EXT "mpg"
  !insertmacro ASSOC_EXT "mpeg"
  !insertmacro ASSOC_EXT "rmvb"
  !insertmacro ASSOC_EXT "rm"
  !insertmacro ASSOC_EXT "vob"
  !insertmacro ASSOC_EXT "ogv"
  !insertmacro ASSOC_EXT "3gp"
  !insertmacro ASSOC_EXT "m4v"
  !insertmacro ASSOC_EXT "mxf"
  !insertmacro ASSOC_EXT "mp3"
  !insertmacro ASSOC_EXT "flac"
  !insertmacro ASSOC_EXT "aac"
  !insertmacro ASSOC_EXT "ape"
  !insertmacro ASSOC_EXT "tak"
  !insertmacro ASSOC_EXT "tta"
  !insertmacro ASSOC_EXT "wv"
  !insertmacro ASSOC_EXT "mpc"
  !insertmacro ASSOC_EXT "ofr"
  !insertmacro ASSOC_EXT "alac"
  !insertmacro ASSOC_EXT "wav"
  !insertmacro ASSOC_EXT "ogg"
  !insertmacro ASSOC_EXT "opus"
  !insertmacro ASSOC_EXT "m4a"
  !insertmacro ASSOC_EXT "dts"
  !insertmacro ASSOC_EXT "ac3"
  !insertmacro ASSOC_EXT "av1"
  !insertmacro ASSOC_EXT "hevc"
  !insertmacro ASSOC_EXT "h265"
  !insertmacro ASSOC_EXT "mka"

  DetailPrint "已注册 38 种媒体格式关联"
!macroend

; 单个扩展名关联宏：先备份原有默认 ProgID，卸载时恢复
!macro ASSOC_EXT EXT
  ReadRegStr $1 HKCU "Software\Classes\.${EXT}" "HuanXiangPlayer_backup"
  ${If} $1 == ""
    ReadRegStr $0 HKCU "Software\Classes\.${EXT}" ""
    ${If} $0 != ""
    ${AndIf} $0 != "HuanXiangPlayer"
      WriteRegStr HKCU "Software\Classes\.${EXT}" "HuanXiangPlayer_backup" "$0"
    ${EndIf}
  ${EndIf}
  WriteRegStr HKCU "Software\Classes\.${EXT}" "" "HuanXiangPlayer"
  WriteRegStr HKCU "Software\Classes\.${EXT}\OpenWithProgids" "HuanXiangPlayer" ""
  WriteRegStr HKCU "Software\Classes\.${EXT}\OpenWithList" "HuanXiangPlayer" ""
  WriteRegStr HKCU "Software\Classes\Applications\HuanXiang Player.exe\SupportedTypes" ".${EXT}" ""
  WriteRegStr HKCU "Software\HuanXiangPlayer\Capabilities\FileAssociations" ".${EXT}" "HuanXiangPlayer"
!macroend

!macro customUnInstall
  ; ---------- 清理扩展名关联 ----------
  !insertmacro UNASSOC_EXT "mp4"
  !insertmacro UNASSOC_EXT "mkv"
  !insertmacro UNASSOC_EXT "avi"
  !insertmacro UNASSOC_EXT "mov"
  !insertmacro UNASSOC_EXT "wmv"
  !insertmacro UNASSOC_EXT "flv"
  !insertmacro UNASSOC_EXT "webm"
  !insertmacro UNASSOC_EXT "ts"
  !insertmacro UNASSOC_EXT "m2ts"
  !insertmacro UNASSOC_EXT "mpg"
  !insertmacro UNASSOC_EXT "mpeg"
  !insertmacro UNASSOC_EXT "rmvb"
  !insertmacro UNASSOC_EXT "rm"
  !insertmacro UNASSOC_EXT "vob"
  !insertmacro UNASSOC_EXT "ogv"
  !insertmacro UNASSOC_EXT "3gp"
  !insertmacro UNASSOC_EXT "m4v"
  !insertmacro UNASSOC_EXT "mxf"
  !insertmacro UNASSOC_EXT "mp3"
  !insertmacro UNASSOC_EXT "flac"
  !insertmacro UNASSOC_EXT "aac"
  !insertmacro UNASSOC_EXT "ape"
  !insertmacro UNASSOC_EXT "tak"
  !insertmacro UNASSOC_EXT "tta"
  !insertmacro UNASSOC_EXT "wv"
  !insertmacro UNASSOC_EXT "mpc"
  !insertmacro UNASSOC_EXT "ofr"
  !insertmacro UNASSOC_EXT "alac"
  !insertmacro UNASSOC_EXT "wav"
  !insertmacro UNASSOC_EXT "ogg"
  !insertmacro UNASSOC_EXT "opus"
  !insertmacro UNASSOC_EXT "m4a"
  !insertmacro UNASSOC_EXT "dts"
  !insertmacro UNASSOC_EXT "ac3"
  !insertmacro UNASSOC_EXT "av1"
  !insertmacro UNASSOC_EXT "hevc"
  !insertmacro UNASSOC_EXT "h265"
  !insertmacro UNASSOC_EXT "mka"

  ; ---------- 清理 ProgID 与注册表项 ----------
  DeleteRegKey HKCU "Software\Classes\HuanXiangPlayer"
  DeleteRegKey HKCU "Software\Classes\Applications\HuanXiang Player.exe"
  DeleteRegKey HKCU "Software\HuanXiangPlayer"
  DeleteRegValue HKCU "Software\RegisteredApplications" "HuanXiangPlayer"

  DetailPrint "已清理媒体格式关联"
!macroend

; 卸载时单个扩展名清理：恢复安装前默认，没有备份则只清自己的默认值
!macro UNASSOC_EXT EXT
  ReadRegStr $0 HKCU "Software\Classes\.${EXT}" "HuanXiangPlayer_backup"
  ${If} $0 != ""
    WriteRegStr HKCU "Software\Classes\.${EXT}" "" "$0"
  ${Else}
    ReadRegStr $1 HKCU "Software\Classes\.${EXT}" ""
    ${If} $1 == "HuanXiangPlayer"
      DeleteRegValue HKCU "Software\Classes\.${EXT}" ""
    ${EndIf}
  ${EndIf}
  DeleteRegValue HKCU "Software\Classes\.${EXT}" "HuanXiangPlayer_backup"
  DeleteRegValue HKCU "Software\Classes\.${EXT}\OpenWithProgids" "HuanXiangPlayer"
  DeleteRegValue HKCU "Software\Classes\.${EXT}\OpenWithList" "HuanXiangPlayer"
  DeleteRegValue HKCU "Software\Classes\Applications\HuanXiang Player.exe\SupportedTypes" ".${EXT}"
  DeleteRegValue HKCU "Software\HuanXiangPlayer\Capabilities\FileAssociations" ".${EXT}"
!macroend
