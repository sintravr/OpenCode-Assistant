# Continuous mouse tracker (low-level WH_MOUSE_LL hook) for live screen sharing.
# Streams compact JSON lines to stdout ~12x per second: position, moving/idle, speed, recent path,
# button state, drag, last click, wheel. Started/stopped by the app while Screen sharing is ON.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public class DaMouseWatch {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct MSLLHOOKSTRUCT { public POINT pt; public uint mouseData; public uint flags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public POINT pt; }
  public delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int idHook, HookProc lpfn, IntPtr hMod, uint threadId);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int code, IntPtr w, IntPtr l);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
  [DllImport("user32.dll")] static extern int GetMessage(out MSG msg, IntPtr hwnd, int min, int max);
  [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG msg);
  [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref MSG msg);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);

  const int WH_MOUSE_LL = 14;
  static readonly object gate = new object();
  static HookProc proc;
  static IntPtr hook = IntPtr.Zero;
  static double lastMoveT = -100, lastClickT = -100, lastWheelT = -100, dragStartT = 0;
  static bool leftDown = false, rightDown = false, dragging = false;
  static int dragFromX = 0, dragFromY = 0, dragToX = 0, dragToY = 0, lastClickX = 0, lastClickY = 0;
  static string lastClickBtn = "";
  static readonly List<int[]> path = new List<int[]>();
  static readonly Stopwatch clock = Stopwatch.StartNew();
  static int prevX = -1, prevY = -1, pollX = int.MinValue, pollY = int.MinValue;
  static double prevT = 0, speed = 0;

  static IntPtr Hook(int nCode, IntPtr wParam, IntPtr lParam) {
    if (nCode >= 0) {
      MSLLHOOKSTRUCT info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
      int msg = wParam.ToInt32();
      double now = clock.Elapsed.TotalSeconds;
      lock (gate) {
        if (msg == 0x200) { // WM_MOUSEMOVE
          lastMoveT = now;
          if (dragging) { dragToX = info.pt.X; dragToY = info.pt.Y; }
        } else if (msg == 0x201) { // left down
          leftDown = true; dragging = true; dragStartT = now;
          dragFromX = info.pt.X; dragFromY = info.pt.Y; dragToX = info.pt.X; dragToY = info.pt.Y;
          lastClickT = now; lastClickBtn = "left"; lastClickX = info.pt.X; lastClickY = info.pt.Y;
        } else if (msg == 0x202) { // left up
          leftDown = false; dragging = false; dragToX = info.pt.X; dragToY = info.pt.Y;
          lastClickT = now; lastClickBtn = "left"; lastClickX = info.pt.X; lastClickY = info.pt.Y;
        } else if (msg == 0x204) { // right down
          rightDown = true; lastClickT = now; lastClickBtn = "right"; lastClickX = info.pt.X; lastClickY = info.pt.Y;
        } else if (msg == 0x205) { // right up
          rightDown = false; lastClickT = now; lastClickBtn = "right"; lastClickX = info.pt.X; lastClickY = info.pt.Y;
        } else if (msg == 0x207) { // middle down
          lastClickT = now; lastClickBtn = "middle"; lastClickX = info.pt.X; lastClickY = info.pt.Y;
        } else if (msg == 0x20A) { // wheel
          lastWheelT = now;
        }
      }
    }
    return CallNextHookEx(hook, nCode, wParam, lParam);
  }

  public static void Run() {
    proc = Hook;
    hook = SetWindowsHookEx(WH_MOUSE_LL, proc, GetModuleHandle(null), 0);
    if (hook == IntPtr.Zero) { Console.WriteLine("{\"error\":\"hook failed\"}"); return; }
    Thread reporter = new Thread(delegate() {
      string inv = CultureInfo.InvariantCulture.NumberFormat != null ? "" : "";
      while (true) {
        Thread.Sleep(80);
        string line;
        lock (gate) {
          POINT p; GetCursorPos(out p);
          double now = clock.Elapsed.TotalSeconds;
          double dt = now - prevT;
          if (prevX >= 0 && dt > 0.01) {
            double dist = Math.Sqrt((p.X - prevX) * (double)(p.X - prevX) + (p.Y - prevY) * (double)(p.Y - prevY));
            speed = 0.6 * speed + 0.4 * (dist / dt);
          }
          // also detect movement by polling: works for touchpads, remote desktop, SetCursorPos, injected input...
          if (p.X != pollX || p.Y != pollY) { lastMoveT = now; pollX = p.X; pollY = p.Y; }
          prevX = p.X; prevY = p.Y; prevT = now;
          path.Add(new int[] { p.X, p.Y });
          while (path.Count > 44) path.RemoveAt(0); // ~3.5 s of samples
          bool moving = (now - lastMoveT) < 0.35;
          double idle = now - lastMoveT; if (idle < 0) idle = now;
          StringBuilder sb = new StringBuilder(2048);
          sb.Append("{\"x\":").Append(p.X).Append(",\"y\":").Append(p.Y);
          sb.Append(",\"moving\":").Append(moving ? "true" : "false");
          sb.Append(",\"idle\":").Append(idle.ToString("0.00", CultureInfo.InvariantCulture));
          sb.Append(",\"speed\":").Append(speed.ToString("0", CultureInfo.InvariantCulture));
          sb.Append(",\"left\":").Append(leftDown ? "true" : "false");
          sb.Append(",\"right\":").Append(rightDown ? "true" : "false");
          if (dragging) {
            sb.Append(",\"drag\":{\"from\":[").Append(dragFromX).Append(",").Append(dragFromY).Append("],\"to\":[").Append(dragToX).Append(",").Append(dragToY).Append("],\"sec\":").Append((now - dragStartT).ToString("0.0", CultureInfo.InvariantCulture)).Append("}");
          }
          if (lastClickBtn.Length > 0 && (now - lastClickT) < 12) {
            sb.Append(",\"click\":{\"button\":\"").Append(lastClickBtn).Append("\",\"ago\":").Append((now - lastClickT).ToString("0.0", CultureInfo.InvariantCulture)).Append(",\"x\":").Append(lastClickX).Append(",\"y\":").Append(lastClickY).Append("}");
          }
          sb.Append(",\"wheelAgo\":").Append((now - lastWheelT >= 0 ? (now - lastWheelT) : 99).ToString("0.0", CultureInfo.InvariantCulture));
          sb.Append(",\"path\":[");
          for (int i = 0; i < path.Count; i++) {
            if (i > 0) sb.Append(",");
            sb.Append("[").Append(path[i][0]).Append(",").Append(path[i][1]).Append("]");
          }
          sb.Append("]}");
          line = sb.ToString();
        }
        try { Console.WriteLine(line); Console.Out.Flush(); } catch (Exception) { break; }
      }
    });
    reporter.IsBackground = true;
    reporter.Start();
    MSG msg;
    while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {
      TranslateMessage(ref msg);
      DispatchMessage(ref msg);
    }
    UnhookWindowsHookEx(hook);
  }

  public static void Stop() {
    if (hook != IntPtr.Zero) { UnhookWindowsHookEx(hook); hook = IntPtr.Zero; }
  }
}
"@ -Language CSharp
[DaMouseWatch]::Run()
