# Prints the window title + UI element under the mouse cursor as compact JSON (for "here / this" context).
# Used by the app when it attaches a screen shot: the model gets text+image of what you point at.
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
try {
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, WindowsBase
  Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WG {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
  public static string Title(int x, int y) {
    var p = new POINT { X = x, Y = y };
    var h = WindowFromPoint(p);
    var r = GetAncestor(h, 2);
    var sb = new StringBuilder(256);
    GetWindowText(r, sb, 256);
    return sb.ToString();
  }
}
"@
  $p = [System.Windows.Forms.Cursor]::Position
  $name = ''
  $type = ''
  $el = [System.Windows.Automation.AutomationElement]::FromPoint([System.Windows.Point]::new($p.X, $p.Y))
  if ($el -ne $null) {
    $name = $el.Current.Name
    $type = ($el.Current.ControlType.ProgrammaticName -replace '^ControlType\.', '')
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $par = $el
    $tries = 0
    while ([string]::IsNullOrWhiteSpace($name) -and $tries -lt 5) {
      $par = $walker.GetParent($par)
      if ($par -eq $null) { break }
      $name = $par.Current.Name
      $type = ($par.Current.ControlType.ProgrammaticName -replace '^ControlType\.', '')
      $tries++
    }
  }
  $title = [WG]::Title($p.X, $p.Y)
  $out = @{ x = $p.X; y = $p.Y; window = [string]$title; element = [string]$name; type = [string]$type } | ConvertTo-Json -Compress
  Write-Output $out
} catch {
  Write-Output '{"x":0,"y":0,"window":"","element":"","type":""}'
}
