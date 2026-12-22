' Opens the task board as its own window. Starts the board server first if it is not running.
' Runs with no console window. Used by the Windows Startup shortcut and the Desktop shortcut.
Option Explicit

Dim sh, fso, dir, port, url, i, exe, node, cand

Set sh  = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir  = fso.GetParentFolderName(WScript.ScriptFullName)
port = 4173
url  = "http://127.0.0.1:" & port & "/"

Function ServerUp()
  Dim h
  On Error Resume Next
  Set h = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  h.setTimeouts 500, 500, 500, 500
  h.open "GET", url & "api/ping", False
  h.send
  ServerUp = (Err.Number = 0 And h.status = 200)
  Err.Clear
End Function

If Not ServerUp() Then
  node = "node"
  For Each cand In Array(sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\nodejs\node.exe", _
                         sh.ExpandEnvironmentStrings("%LocalAppData%") & "\Programs\nodejs\node.exe")
    If fso.FileExists(cand) Then node = """" & cand & """" : Exit For
  Next
  sh.CurrentDirectory = dir
  sh.Run "cmd /c " & node & " server.js", 0, False
  For i = 1 To 40
    WScript.Sleep 250
    If ServerUp() Then Exit For
  Next
End If

exe = ""
For Each cand In Array(sh.ExpandEnvironmentStrings("%ProgramFiles(x86)%") & "\Microsoft\Edge\Application\msedge.exe", _
                       sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\Microsoft\Edge\Application\msedge.exe", _
                       sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\Google\Chrome\Application\chrome.exe")
  If fso.FileExists(cand) Then exe = cand : Exit For
Next

If exe <> "" Then
  sh.Run """" & exe & """ --app=" & url & " --window-size=1440,880", 1, False
Else
  sh.Run url, 1, False
End If
