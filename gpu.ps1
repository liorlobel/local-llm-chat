# What gpu.js runs: this text goes to PowerShell as an -EncodedCommand, and the kind of call is in the
# environment variable LLMCHAT_GPU_MODE (not on standard input: the shell drops a block that spans lines there):
#
#   Show        read NVIDIA's global "Preferred graphics processor" and print it
#   Integrated  set it to 0x00: everything on the Intel GPU unless an app profile says otherwise
#   Auto        set it to 0x10: NVIDIA's factory default ("Auto-select")
#   Nvidia      set it to 0x01: "High-performance NVIDIA processor"
#   Holders     print, as JSON, the dedicated GPU memory each program holds (what the memory
#               warning names); nothing is changed
#
# The setting is written through NVAPI's DRS functions, the way NVIDIA Control Panel does it (Manage 3D
# settings > Global Settings), then read back. Two base-profile DWORDs carry it: SHIM_MCCOMPAT
# (0x10F9DC80) and SHIM_RENDERING_MODE (0x10F9DC81). Only programs started AFTER a change are
# affected; CUDA (llama-server) never is. It is the same code as the LLM Tray indicator's.
$ErrorActionPreference = 'Stop'
try {
  $mode = $env:LLMCHAT_GPU_MODE
  if ($mode -eq 'Holders') {
    $rows = @()
    foreach ($x in (Get-Counter '\GPU Process Memory(*)\Dedicated Usage').CounterSamples) {
      if ($x.InstanceName -match '^pid_(\d+)_luid_(0x[0-9a-fA-F]+_0x[0-9a-fA-F]+)_phys_\d+$') {
        $p = Get-Process -Id ([int]$matches[1]) -ErrorAction SilentlyContinue
        if ($p) { $rows += [pscustomobject]@{ name = $p.ProcessName; luid = $matches[2]; mb = [int64]($x.CookedValue / 1MB) } }
      }
    }
    if ($rows.Count -eq 0) { '[]' } else { ConvertTo-Json -Compress -InputObject @($rows) }
    exit 0
  }
  if (@('Show', 'Integrated', 'Auto', 'Nvidia') -notcontains $mode) { throw "Unknown mode '$mode'" }
  Add-Type -TypeDefinition @'
using System; using System.Text; using System.Runtime.InteropServices;
public static class NvPrefGpu {
  [DllImport("nvapi64.dll", EntryPoint="nvapi_QueryInterface", CallingConvention=CallingConvention.Cdecl)] static extern IntPtr QI(uint id);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)] delegate int D0();
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)] delegate int DOut(out IntPtr s);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)] delegate int DS(IntPtr s);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)] delegate int DSOut(IntPtr s, out IntPtr p);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)] delegate int DGet(IntPtr s, IntPtr p, uint id, IntPtr setting);
  [UnmanagedFunctionPointer(CallingConvention.Cdecl)] delegate int DSet(IntPtr s, IntPtr p, IntPtr setting);
  static Delegate F(uint id, Type t) { IntPtr p = QI(id); if (p == IntPtr.Zero) throw new Exception("NVAPI function 0x" + id.ToString("X8") + " not found"); return Marshal.GetDelegateForFunctionPointer(p, t); }
  const int SZ = 12320, OFF_ID = 4100, OFF_TYPE = 4104, OFF_CUR = 8220;   // NVDRS_SETTING_V1
  static readonly uint[] IDS = { 0x10F9DC80u, 0x10F9DC81u };               // SHIM_MCCOMPAT, SHIM_RENDERING_MODE
  static IntPtr Session(out IntPtr prof) {
    int r = ((D0)F(0x0150E828, typeof(D0)))(); if (r != 0) throw new Exception("NvAPI_Initialize " + r);
    IntPtr s; r = ((DOut)F(0x0694D52E, typeof(DOut)))(out s); if (r != 0) throw new Exception("DRS_CreateSession " + r);
    r = ((DS)F(0x375DBD6B, typeof(DS)))(s); if (r != 0) throw new Exception("DRS_LoadSettings " + r);
    r = ((DSOut)F(0xDA8466A0, typeof(DSOut)))(s, out prof); if (r != 0) throw new Exception("DRS_GetBaseProfile " + r);
    return s;
  }
  static IntPtr NewSetting(uint id) {
    IntPtr b = Marshal.AllocHGlobal(SZ);
    for (int i = 0; i < SZ; i++) Marshal.WriteByte(b, i, 0);
    Marshal.WriteInt32(b, 0, SZ | (1 << 16));                               // NVDRS_SETTING_VER
    Marshal.WriteInt32(b, OFF_ID, unchecked((int)id));
    return b;
  }
  public static string Get() {
    IntPtr prof; IntPtr s = Session(out prof); var sb = new StringBuilder();
    try {
      foreach (uint id in IDS) {
        IntPtr b = NewSetting(id);
        try {
          int r = ((DGet)F(0x73BF8338, typeof(DGet)))(s, prof, id, b);
          sb.Append(r == 0 ? string.Format("0x{0:X8}=0x{1:X8} ", id, (uint)Marshal.ReadInt32(b, OFF_CUR)) : string.Format("0x{0:X8}=status {1} ", id, r));
        } finally { Marshal.FreeHGlobal(b); }
      }
    } finally { ((DS)F(0xDAD9CFF8, typeof(DS)))(s); }
    return sb.ToString().Trim();
  }
  public static string Set(uint value) {
    IntPtr prof; IntPtr s = Session(out prof); var sb = new StringBuilder();
    try {
      foreach (uint id in IDS) {
        IntPtr b = NewSetting(id);
        try {
          Marshal.WriteInt32(b, OFF_TYPE, 0);                               // NVDRS_DWORD_TYPE
          Marshal.WriteInt32(b, OFF_CUR, unchecked((int)value));
          int r = ((DSet)F(0x577DD202, typeof(DSet)))(s, prof, b);          // NvAPI_DRS_SetSetting
          if (r != 0) throw new Exception(string.Format("DRS_SetSetting 0x{0:X8} failed: {1}{2}", id, r, r == -137 ? " (needs an elevated prompt)" : ""));
          sb.AppendFormat("set 0x{0:X8}=0x{1:X8}; ", id, value);
        } finally { Marshal.FreeHGlobal(b); }
      }
      int rs = ((DS)F(0xFCBC7E14, typeof(DS)))(s);                          // NvAPI_DRS_SaveSettings
      if (rs != 0) throw new Exception("DRS_SaveSettings failed: " + rs + (rs == -137 ? " (needs an elevated prompt)" : ""));
      sb.Append("saved");
    } finally { ((DS)F(0xDAD9CFF8, typeof(DS)))(s); }
    return sb.ToString();
  }
}
'@
  $now = [NvPrefGpu]::Get()
  if ($mode -eq 'Show') { $now; exit 0 }
  $value = @{ Integrated = 0x00; Auto = 0x10; Nvidia = 0x01 }[$mode]
  # Already what was asked for (the app asks at every change of state): write nothing.
  if ($now -eq ('0x10F9DC80=0x{0:X8} 0x10F9DC81=0x{0:X8}' -f $value)) { "$now (already set, nothing written)"; exit 0 }
  [NvPrefGpu]::Set([uint32]$value) | Out-Null
  [NvPrefGpu]::Get()
  exit 0
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
