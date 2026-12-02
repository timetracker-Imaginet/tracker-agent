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
  ; A real removal (not an update): let the agent tell the server it is being uninstalled.
  ${ifNot} ${isUpdated}
    ExecWait '"$INSTDIR\Time Tracker.exe" --uninstalling'
  ${endIf}
  nsExec::Exec 'schtasks /Delete /F /TN "Time Tracker agent restart"'
!macroend
