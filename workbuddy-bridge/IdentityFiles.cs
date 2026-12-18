using System.Net;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Security.Principal;
using System.Text;

namespace OurFuture.WorkBuddy;

internal sealed class IdentityFiles
{
    private readonly SecurityIdentifier user = WindowsIdentity.GetCurrent().User
        ?? throw new InvalidOperationException("无法确认 Windows 用户。");
    private readonly string root;
    public string HubDirectory => Path.Combine(root, "hub");
    public string DeviceDirectory => Path.Combine(root, "device");

    public IdentityFiles(string directory)
    {
        root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory));
        if (root.StartsWith(@"\\", StringComparison.Ordinal) || Path.GetPathRoot(root) == root)
            throw new ArgumentException("请选择本地磁盘上的专用身份目录。");
        EnsurePrivateDirectory(root);
    }

    private static void RejectLinks(string path)
    {
        for (var entry = new DirectoryInfo(path); entry != null; entry = entry.Parent)
        {
            // GetAttributes also detects a dangling reparse point.
            try
            {
                if ((File.GetAttributes(entry.FullName) & FileAttributes.ReparsePoint) != 0)
                    throw new IOException("身份目录和文件不能使用重解析点。");
            }
            catch (FileNotFoundException) { }
            catch (DirectoryNotFoundException) { }
        }
    }

    private void CheckAccess(FileSystemSecurity descriptor)
    {
        if (!user.Equals(descriptor.GetOwner(typeof(SecurityIdentifier))))
            throw new UnauthorizedAccessException("身份目录或文件的所有者不是当前用户。");
        var allowed = false;
        foreach (FileSystemAccessRule rule in descriptor.GetAccessRules(true, true, typeof(SecurityIdentifier)))
        {
            if (rule.AccessControlType != AccessControlType.Allow) continue;
            if (!user.Equals(rule.IdentityReference))
                throw new UnauthorizedAccessException("身份目录或文件的权限超出了当前 Windows 用户。");
            allowed = true;
        }
        if (!allowed) throw new UnauthorizedAccessException("身份目录或文件缺少用户专属 ACL。");
    }

    private void EnsurePrivateDirectory(string path)
    {
        RejectLinks(path);
        var info = new DirectoryInfo(path);
        if (!info.Exists)
        {
            Directory.CreateDirectory(info.Parent!.FullName);
            var security = new DirectorySecurity();
            security.SetOwner(user);
            security.SetAccessRuleProtection(true, false);
            security.AddAccessRule(new FileSystemAccessRule(user, FileSystemRights.FullControl,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                PropagationFlags.None, AccessControlType.Allow));
            info.Create(security);
        }
        CheckAccess(info.GetAccessControl());
    }

    public string ReadPrivateText(string file) => Encoding.UTF8.GetString(ReadPrivateBytes(file));

    private byte[] ReadPrivateBytes(string file)
    {
        RejectLinks(file);
        CheckAccess(new FileInfo(file).GetAccessControl());
        return File.ReadAllBytes(file);
    }

    private static void WriteNew(string file, ReadOnlySpan<byte> bytes)
    {
        using var output = new FileStream(file, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        output.Write(bytes);
        output.Flush(true);
    }

    public void EnsureIdentity(bool hub)
    {
        var destination = hub ? HubDirectory : DeviceDirectory;
        if (!Directory.Exists(destination))
        {
            var temp = Path.Combine(root, "creating-" + Guid.NewGuid().ToString("N"));
            EnsurePrivateDirectory(temp);
            try
            {
                CreateIdentity(temp, hub);
                try { Directory.Move(temp, destination); }
                catch (IOException) when (Directory.Exists(destination)) { }
            }
            finally
            {
                if (Directory.Exists(temp))
                {
                    File.Delete(Path.Combine(temp, hub ? "hub-key.pem" : "device.pfx.dpapi"));
                    File.Delete(Path.Combine(temp, hub ? "hub-cert.pem" : "device-cert.pem"));
                    Directory.Delete(temp);
                }
            }
        }
        EnsurePrivateDirectory(destination);
    }

    private static void CreateIdentity(string directory, bool hub)
    {
        using var rsa = RSA.Create(3072);
        // Distinct self-signed device names let TLS select the peer certificate
        // even when several Windows profiles are trusted by the same listener.
        var subject = hub ? "CN=Our Future WorkBuddy Hub" :
            "CN=Our Future WorkBuddy Device " + Convert.ToHexString(SHA256.HashData(rsa.ExportSubjectPublicKeyInfo()).AsSpan(0, 12));
        var request = new CertificateRequest(subject, rsa, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        request.CertificateExtensions.Add(new X509BasicConstraintsExtension(false, false, 0, true));
        var usage = X509KeyUsageFlags.DigitalSignature;
        if (hub) usage |= X509KeyUsageFlags.KeyEncipherment;
        request.CertificateExtensions.Add(new X509KeyUsageExtension(usage, true));
        request.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(
            new OidCollection { new(hub ? "1.3.6.1.5.5.7.3.1" : "1.3.6.1.5.5.7.3.2") }, false));
        if (hub)
        {
            var san = new SubjectAlternativeNameBuilder();
            san.AddIpAddress(IPAddress.Loopback);
            request.CertificateExtensions.Add(san.Build());
        }
        var now = DateTimeOffset.UtcNow;
        using var certificate = request.CreateSelfSigned(now.AddMinutes(-2), now.AddYears(1));
        WriteNew(Path.Combine(directory, hub ? "hub-cert.pem" : "device-cert.pem"),
            Encoding.ASCII.GetBytes(certificate.ExportCertificatePem()));
        if (hub)
        {
            var pem = Encoding.ASCII.GetBytes(rsa.ExportPkcs8PrivateKeyPem());
            try { WriteNew(Path.Combine(directory, "hub-key.pem"), pem); }
            finally { CryptographicOperations.ZeroMemory(pem); }
        }
        else
        {
            var pfx = certificate.Export(X509ContentType.Pfx);
            try
            {
                var encrypted = ProtectedData.Protect(pfx, null, DataProtectionScope.CurrentUser);
                WriteNew(Path.Combine(directory, "device.pfx.dpapi"), encrypted);
            }
            finally { CryptographicOperations.ZeroMemory(pfx); }
        }
    }

    public X509Certificate2 LoadHub()
    {
        EnsureIdentity(true);
        return X509Certificate2.CreateFromPem(ReadPrivateText(Path.Combine(HubDirectory, "hub-cert.pem")),
            ReadPrivateText(Path.Combine(HubDirectory, "hub-key.pem")));
    }

    public X509Certificate2 LoadDevice()
    {
        EnsureIdentity(false);
        var blob = ReadPrivateBytes(Path.Combine(DeviceDirectory, "device.pfx.dpapi"));
        var pfx = ProtectedData.Unprotect(blob, null, DataProtectionScope.CurrentUser);
        try
        {
            // Schannel requires a named key container. The transient imported key is released on Dispose.
            var privateIdentity = new X509Certificate2(pfx, (string?)null, X509KeyStorageFlags.UserKeySet);
            try
            {
                using var publicIdentity = X509Certificate2.CreateFromPem(ReadPrivateText(Path.Combine(DeviceDirectory, "device-cert.pem")));
                if (!publicIdentity.RawData.AsSpan().SequenceEqual(privateIdentity.RawData) || !privateIdentity.HasPrivateKey)
                    throw new CryptographicException("设备公钥与本机私钥不匹配。");
                return privateIdentity;
            }
            catch { privateIdentity.Dispose(); throw; }
        }
        finally { CryptographicOperations.ZeroMemory(pfx); }
    }

    public string ConnectionFile(string project, bool pending)
    {
        var directory = Path.Combine(root, "connections");
        EnsurePrivateDirectory(directory);
        var id = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(project)));
        return Path.Combine(directory, id + (pending ? ".pending.json" : ".json"));
    }

    public void StoreConnection(string file, byte[] bytes)
    {
        RejectLinks(file);
        var temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try { WriteNew(temp, bytes); File.Move(temp, file, true); }
        finally { File.Delete(temp); }
    }

    public IDisposable LockConnection(string confirmedFile)
    {
        var file = Path.ChangeExtension(confirmedFile, ".lock");
        RejectLinks(file);
        try { return new FileStream(file, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
        catch (IOException ex) when ((ex.HResult & 0xFFFF) is 32 or 33)
        {
            throw new IOException("另一个桥接进程正在处理这个项目，请稍后重试。", ex);
        }
    }

    public string ReplyFile(string hub, string device, string project, string task)
    {
        var directory = Path.Combine(root, "outbox");
        EnsurePrivateDirectory(directory);
        var id = SHA256.HashData(Encoding.UTF8.GetBytes(string.Join("\0", hub, device, project, task)));
        return Path.Combine(directory, Convert.ToHexString(id) + ".dpapi");
    }

    public void SaveReply(string path, byte[] plain)
    {
        try { StoreConnection(path, ProtectedData.Protect(plain, null, DataProtectionScope.CurrentUser)); }
        finally { CryptographicOperations.ZeroMemory(plain); }
    }

    public byte[]? LoadReply(string path)
    {
        if (!File.Exists(path)) return null;
        return ProtectedData.Unprotect(ReadPrivateBytes(path), null, DataProtectionScope.CurrentUser);
    }
}
