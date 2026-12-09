// Tiny Windows helper for the Time Tracker agent (replaces the old long-running PowerShell loop).
// Every 3 s: writes the program in front + its window title as one JSON line.
// Every 30 s: writes the names of running programs. Exits when the agent closes our stdin.
// Build: C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /optimize /target:winexe /out:native\ttwatch.exe native\ttwatch.cs
using System; using System.Diagnostics; using System.Runtime.InteropServices; using System.Text;
using System.Threading; using System.Collections.Generic; using System.IO;

static class TTWatch {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);

  static string Esc(string s) {
    var b = new StringBuilder(s.Length + 8);
    foreach (char c in s) {
      if (c == '"' || c == '\\') { b.Append('\\').Append(c); }
      else if (c < 0x20) { b.Append("\\u").Append(((int)c).ToString("x4")); }
      else b.Append(c);
    }
    return b.ToString();
  }

  static void Main() {
    var stdout = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)); stdout.AutoFlush = true;
    // Agent gone (stdin closed) => stop, so we never linger as an orphan.
    var t = new Thread(() => { try { Console.OpenStandardInput().CopyTo(Stream.Null); } catch { } Environment.Exit(0); });
    t.IsBackground = true; t.Start();
    var sb = new StringBuilder(512); int i = 0; uint lastPid = 0; string lastName = "";
    while (true) {
      try {
        IntPtr h = GetForegroundWindow(); sb.Clear(); GetWindowText(h, sb, 512);
        uint pid; GetWindowThreadProcessId(h, out pid);
        if (pid != lastPid) { lastPid = pid; lastName = ""; try { using (var p = Process.GetProcessById((int)pid)) lastName = p.ProcessName; } catch { } }
        stdout.WriteLine("{\"t\":\"front\",\"app\":\"" + Esc(lastName) + "\",\"title\":\"" + Esc(sb.ToString()) + "\"}");
        if (i % 10 == 0) {
          var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
          foreach (var p in Process.GetProcesses()) { try { names.Add(p.ProcessName); } catch { } p.Dispose(); }
          stdout.WriteLine("{\"t\":\"procs\",\"names\":\"" + Esc(string.Join("|", names)) + "\"}");
        }
      } catch (IOException) { return; } catch { }
      i++; Thread.Sleep(3000);
    }
  }
}
