' Silent GUI-subsystem launcher for Windows Scheduled Tasks (zero console window flash).
' Usage: wscript.exe //B //NoLogo run-hidden.vbs <exe> [args...]
Option Explicit
Dim args, i, cmd, arg, sh, exitCode
Set args = WScript.Arguments
If args.Count = 0 Then WScript.Quit 1

cmd = ""
For i = 0 To args.Count - 1
  arg = args(i)
  If i > 0 Then cmd = cmd & " "
  If InStr(arg, " ") > 0 Or InStr(arg, vbTab) > 0 Or arg = "" Then
    cmd = cmd & """" & Replace(arg, """", "\""") & """"
  Else
    cmd = cmd & arg
  End If
Next

Set sh = CreateObject("WScript.Shell")
exitCode = sh.Run(cmd, 0, True)
WScript.Quit exitCode
