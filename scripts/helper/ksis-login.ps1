# Keeps the KSIS sign-in (user name and password) in Windows Credential Manager, so the
# KSIS helper can sign in to KSIS by itself when KSIS ends its sign-in. The password is
# kept encrypted by Windows for this Windows account only; it never goes to CenterLine.
#
#   save    asks for the KSIS user name and password and stores them (run this yourself)
#   remove  deletes them again (the helper then asks you to sign in, as before)
#   read    used by the helper; prints them for the helper process only
#
# To see or delete it by hand: Control Panel > Credential Manager > Windows Credentials >
# "CenterLine KSIS".
param([ValidateSet('save', 'remove', 'read')][string]$Action = 'save')
$Target = 'CenterLine KSIS'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class CenterLineCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredRead(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredWrite(ref CREDENTIAL cred, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredDelete(string target, int type, int flags);
  [DllImport("advapi32.dll")]
  static extern void CredFree(IntPtr cred);
  const int GENERIC = 1, PERSIST_LOCAL_MACHINE = 2;

  public static string[] Read(string target) {
    IntPtr p;
    if (!CredRead(target, GENERIC, 0, out p)) return null;
    try {
      var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      var pw = c.CredentialBlobSize > 0 ? Marshal.PtrToStringUni(c.CredentialBlob, c.CredentialBlobSize / 2) : "";
      return new string[] { c.UserName ?? "", pw };
    } finally { CredFree(p); }
  }
  public static bool Write(string target, string user, string pw) {
    var bytes = Encoding.Unicode.GetBytes(pw);
    var c = new CREDENTIAL();
    c.Type = GENERIC; c.TargetName = target; c.UserName = user; c.Persist = PERSIST_LOCAL_MACHINE;
    c.CredentialBlobSize = bytes.Length; c.CredentialBlob = Marshal.AllocCoTaskMem(bytes.Length);
    try { Marshal.Copy(bytes, 0, c.CredentialBlob, bytes.Length); return CredWrite(ref c, 0); }
    finally { Marshal.FreeCoTaskMem(c.CredentialBlob); }
  }
  public static bool Delete(string target) { return CredDelete(target, GENERIC, 0); }
}
'@

switch ($Action) {
  'read' {
    $c = [CenterLineCred]::Read($Target)
    if ($null -eq $c -or -not $c[0] -or -not $c[1]) { 'null' } else { @{ user = $c[0]; password = $c[1] } | ConvertTo-Json -Compress }
  }
  'remove' {
    if ([CenterLineCred]::Delete($Target)) { 'Removed the saved KSIS sign-in.' } else { 'There was no saved KSIS sign-in.' }
  }
  'save' {
    Write-Host 'Saves your KSIS sign-in on this computer (Windows Credential Manager) so the'
    Write-Host 'KSIS helper can sign in to KSIS by itself. Nothing you type here is shown.'
    $user = Read-Host 'KSIS user name'
    $secure = Read-Host 'KSIS password' -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { $pw = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
    if (-not $user -or -not $pw) { Write-Host 'Nothing saved: the user name and password are both needed.' -ForegroundColor Yellow; exit 1 }
    if ([CenterLineCred]::Write($Target, $user.Trim(), $pw)) {
      Write-Host 'Saved. The KSIS helper will now sign in to KSIS by itself.' -ForegroundColor Green
    } else {
      Write-Host 'Windows did not save it. Run this again.' -ForegroundColor Yellow; exit 1
    }
  }
}
