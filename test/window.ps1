# The app window of one process: prints whether it is visible, and closes it when asked.
param([uint32]$id, [switch]$close)
Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices;
public class Win {
  delegate bool Each(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each p, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static string Look(uint id, bool close) {
    string r = "missing";
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); var c = new StringBuilder(99); GetClassName(h, c, 99);
      if (p == id && c.ToString() == "Tauri Window") { r = IsWindowVisible(h) ? "visible" : "hidden"; if (close) PostMessage(h, 0x10, IntPtr.Zero, IntPtr.Zero); } return true; }, IntPtr.Zero);
    return r;
  }
}
'@
[Win]::Look($id, $close)
