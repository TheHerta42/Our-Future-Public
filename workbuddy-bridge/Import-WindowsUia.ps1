param([Parameter(Mandatory=$true)][string]$Output)
$ErrorActionPreference='Stop'
# Import the Windows SDK's public COM type library. Windows PowerShell includes
# the .NET Framework importer, so a separate SDK tool or NuGet package is unnecessary.
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
public sealed class WorkBuddyUiaImporter : ITypeLibImporterNotifySink {
    [DllImport("oleaut32.dll", CharSet=CharSet.Unicode, PreserveSig=false)]
    static extern void LoadTypeLibEx(string path, int kind, [MarshalAs(UnmanagedType.Interface)]out object lib);
    public Assembly ResolveRef(object lib) { throw new NotSupportedException("Unexpected external UI Automation type library."); }
    public void ReportEvent(ImporterEventKind kind, int code, string message) {
        if(kind == ImporterEventKind.ERROR_REFTOINVALIDTYPELIB) throw new InvalidOperationException(message);
    }
    public static void Import(string file) {
        object lib;
        LoadTypeLibEx(Path.Combine(Environment.SystemDirectory,"UIAutomationCore.dll"),2,out lib);
        try {
            var assembly = new TypeLibConverter().ConvertTypeLibToAssembly(lib,file,
                TypeLibImporterFlags.None,new WorkBuddyUiaImporter(),null,null,"WorkBuddy.Windows.UIAutomation",null);
            assembly.Save(Path.GetFileName(file));
        } finally { Marshal.ReleaseComObject(lib); }
    }
}
'@
[WorkBuddyUiaImporter]::Import([IO.Path]::GetFullPath($Output))
