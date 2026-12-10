; Extra installer steps for the Time Tracker agent.
; A per-user scheduled task starts the agent every minute (the shortest Windows allows). If it is already
; running, the new copy exits at once (single instance), so this only matters after someone ends it.

!macro customInstall
  nsExec::Exec 'schtasks /Create /F /SC MINUTE /MO 1 /TN "Time Tracker agent restart" /TR "\"$INSTDIR\Time Tracker.exe\" --hidden"'
  ; Windows creates the task with "don't start on battery / stop on battery", so on a laptop it never ran.
  ; Allow battery, never time-limit it, and run as soon as possible after a missed start (sleep, PC off).
  nsExec::Exec 'powershell -NoProfile -ExecutionPolicy Bypass -Command "Set-ScheduledTask -TaskName ''Time Tracker agent restart'' -Settings (New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit 0 -MultipleInstances IgnoreNew)"'
!macroend

!macro customUnInstall
  ; Stop the per-minute restart task first, so nothing relaunches the agent mid-uninstall.
  nsExec::Exec 'schtasks /Delete /F /TN "Time Tracker agent restart"'
  ; A real removal (not an update): tell the server it is being uninstalled, then fully clean up.
  ${ifNot} ${isUpdated}
    ; Report the uninstall to the server while the agent can still reach it.
    ExecWait '"$INSTDIR\Time Tracker.exe" --uninstalling'
    ; Kill any still-running copies so their files can be deleted (otherwise the app lingers in Apps).
    nsExec::Exec 'taskkill /F /IM "Time Tracker.exe"'
    ; Remove the auto-start entry so it cannot resurrect itself at the next login.
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.Time Tracker"
    ; Wipe the per-user data folder (device token, outbox, widget position, greeting markers). The report
    ; above already flushed pending events; clearing this means a later install — especially by a DIFFERENT
    ; person on the same PC — starts clean instead of inheriting the old queue and the old signed-in session.
    RMDir /r "$APPDATA\time-tracker-agent"
  ${endIf}
!macroend
