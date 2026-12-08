import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const MAX_TEXT_BYTES = 32 * 1024;
const MAX_ENTRIES = 8192;
const INVALID_COMPONENT = /[\u0000-\u001f<>:"|?*]|[ .]$/;
const DEVICE_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i;

const ACL_ERRORS = {
  40: "Private state must be a direct child of the Windows account's LocalAppData directory.",
  41: "LocalAppData must be on local NTFS and cannot be a reparse point.",
  42: "The Windows access token has an unexpected default owner. Run Future Worker as your normal Windows user.",
  43: "Windows could not create the protected private state directory.",
  44: "The private state root does not exist.",
  45: "Windows could not inspect the private state directory or its security descriptor.",
  46: "Private state contains too many entries.",
  47: "Private state contains a reparse point.",
  48: "The private state root must be a directory.",
  49: "A state entry has an unexpected Windows owner.",
  50: "The private state root must have a protected DACL.",
  51: "The ACL is missing or contains a rule other than an allow rule for the Windows user or SYSTEM.",
  52: "An entry is missing full access for the Windows user or does not inherit that access to future files and subdirectories.",
};

// Create the root with its final ACL and verify the existing tree before any
// caller can write credentials. Return only fixed failure codes to the caller.
const CHECK_ACL = String.raw`
$ErrorActionPreference = 'Stop'
$stage = 40
try {
  $root = $env:FUTURE_WORKER_STATE_CHECK_ROOT
  $localAppData = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
  if (!$localAppData -or ![String]::Equals([IO.Path]::GetDirectoryName($root), $localAppData.TrimEnd([char]'\'), [StringComparison]::OrdinalIgnoreCase)) {
    exit 40
  }
  $stage = 41
  $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($root))
  if ($drive.DriveFormat -ne 'NTFS' -or ([IO.File]::GetAttributes($localAppData) -band [IO.FileAttributes]::ReparsePoint)) {
    exit 41
  }

  $stage = 42
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $user = $identity.User
  $account = $user.Value
  $services = 'S-1-5-18'
  # Elevated tokens may give newly created descendants the built-in Administrators
  # owner. Local administrators can already take ownership. The state root still
  # names the account explicitly, and the DACL below never grants Administrators.
  $administrators = 'S-1-5-32-544'
  if ($identity.Owner.Value -ne $account -and $identity.Owner.Value -ne $services -and $identity.Owner.Value -ne $administrators) {
    exit 42
  }

  $stage = 43
  if (![IO.Directory]::Exists($root) -and ![IO.File]::Exists($root)) {
    if ($env:FUTURE_WORKER_STATE_CHECK_CREATE -ne '1') { exit 44 }
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    # A protected DACL gives the account and SYSTEM inheritable full access.
    $acl.SetSecurityDescriptorSddlForm('O:' + $account + 'D:P(A;OICI;FA;;;' + $account + ')(A;OICI;FA;;;SY)')
    [void][IO.Directory]::CreateDirectory($root, $acl)
  }

  $stage = 45
  $full = [int][Security.AccessControl.FileSystemRights]::FullControl
  $inheritAce = 3 # ObjectInherit | ContainerInherit
  $limitedAce = 12 # NoPropagateInherit | InheritOnly
  $pending = [Collections.Generic.Stack[string]]::new()
  $pending.Push($root)
  $count = 0
  while ($pending.Count -gt 0) {
    $name = $pending.Pop()
    $count++
    if ($count -gt 8192) { exit 46 }
    $attributes = [IO.File]::GetAttributes($name)
    if ($attributes -band [IO.FileAttributes]::ReparsePoint) { exit 47 }
    $directory = [bool]($attributes -band [IO.FileAttributes]::Directory)
    if ($name -eq $root -and !$directory) { exit 48 }
    $acl = if ($directory) { [IO.Directory]::GetAccessControl($name) } else { [IO.File]::GetAccessControl($name) }
    $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
    if ($null -eq $descriptor.DiscretionaryAcl) { exit 51 }
    $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
    if ($owner -ne $account -and $owner -ne $services -and ($name -eq $root -or $owner -ne $administrators)) { exit 49 }
    if ($name -eq $root -and !$acl.AreAccessRulesProtected) { exit 50 }
    $userFull = $false
    foreach ($ace in $descriptor.DiscretionaryAcl) {
      if ($ace.AceType -ne [Security.AccessControl.AceType]::AccessAllowed -or ($ace.SecurityIdentifier.Value -ne $account -and $ace.SecurityIdentifier.Value -ne $services)) {
        exit 51
      }
      $flags = [int]$ace.AceFlags
      if ($ace.SecurityIdentifier.Value -eq $account -and ($ace.AccessMask -band $full) -eq $full -and
          ($flags -band $limitedAce) -eq 0 -and (!$directory -or ($flags -band $inheritAce) -eq $inheritAce)) {
        $userFull = $true
      }
    }
    if (!$userFull) { exit 52 }
    if ($directory) {
      foreach ($child in [IO.Directory]::EnumerateFileSystemEntries($name)) {
        if ($count + $pending.Count -ge 8192) { exit 46 }
        $pending.Push($child)
      }
    }
  }
} catch { exit $stage }
`;

function absoluteLocalPath(value) {
  if (typeof value !== "string" || !/^[a-z]:[\\/]/i.test(value)) {
    throw new Error("Private state requires an absolute local Windows path.");
  }
  const components = value.slice(3).split(/[\\/]/);
  if (components.some((part) => part && (INVALID_COMPONENT.test(part) || DEVICE_NAME.test(part)))) {
    throw new Error("Private state path contains an invalid Windows name.");
  }
  return path.resolve(value);
}

function samePath(left, right) {
  return path.relative(left, right) === "";
}

function verifyAcl(root, create) {
  const systemRoot = absoluteLocalPath(process.env.SystemRoot);
  const powershell = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    const command = Buffer.from(CHECK_ACL, "utf16le").toString("base64");
    execFileSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", command], {
      env: {
        SystemRoot: systemRoot,
        WINDIR: systemRoot,
        USERPROFILE: process.env.USERPROFILE,
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        FUTURE_WORKER_STATE_CHECK_ROOT: root,
        FUTURE_WORKER_STATE_CHECK_CREATE: create ? "1" : "0",
      },
      stdio: ["ignore", "ignore", "pipe"],
      timeout: 45_000,
      windowsHide: true,
    });
  } catch (error) {
    const reason = ACL_ERRORS[error?.status] ??
      "Windows PowerShell did not complete verification. Check that Windows PowerShell 5.1 is available and permitted to run.";
    throw new Error(`Could not verify the private state ACL. ${reason}`);
  }
}

function lstatMissing(filename) {
  try {
    return fs.lstatSync(filename, { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

function requireRegular(stat) {
  if (!stat?.isFile() || stat.nlink !== 1n) {
    throw new Error("Private state file must be regular and have exactly one link.");
  }
}

function requireDirectory(filename, stat) {
  if (!stat?.isDirectory() || !samePath(fs.realpathSync.native(filename), filename)) {
    throw new Error("Private state directory must be regular and may not be redirected.");
  }
}

export function openWindowsPrivateState(root, { create = false } = {}) {
  if (process.platform !== "win32") throw new Error("Private state requires native Windows.");
  const localAppData = absoluteLocalPath(process.env.LOCALAPPDATA);
  const absoluteRoot = absoluteLocalPath(root);
  if (!samePath(path.dirname(absoluteRoot), localAppData)) {
    throw new Error("Private state must be a direct child of LocalAppData.");
  }
  requireDirectory(localAppData, lstatMissing(localAppData));
  if (!create && !lstatMissing(absoluteRoot)) {
    throw Object.assign(new Error("Private state directory does not exist."), { code: "ENOENT" });
  }
  verifyAcl(absoluteRoot, create);
  const rootStat = lstatMissing(absoluteRoot);
  requireDirectory(absoluteRoot, rootStat);

  function checkDirectory(dir) {
    let current = absoluteLocalPath(dir);
    const relative = path.relative(absoluteRoot, current);
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
      throw new Error("Private state path is outside its root.");
    }
    while (!samePath(current, absoluteRoot)) {
      requireDirectory(current, lstatMissing(current));
      current = path.dirname(current);
    }
    const stat = lstatMissing(absoluteRoot);
    requireDirectory(absoluteRoot, stat);
    if (stat.dev !== rootStat.dev || stat.ino !== rootStat.ino) {
      throw new Error("Private state root changed since its ACL was verified.");
    }
  }

  function checkedFile(file, allowMissing = false) {
    const filename = absoluteLocalPath(file);
    checkDirectory(path.dirname(filename));
    const stat = lstatMissing(filename);
    if (stat) {
      requireRegular(stat);
      if (!samePath(fs.realpathSync.native(filename), filename)) {
        throw new Error("Private state file may not be redirected.");
      }
    } else if (!allowMissing) {
      throw Object.assign(new Error("Private state file does not exist."), { code: "ENOENT" });
    }
    return { filename, stat };
  }

  // Node supplies the actual hardlink count for NTFS files. Reject aliases in
  // existing state at startup and recheck the paths opened by runtime callers.
  const pending = [absoluteRoot];
  let count = 0;
  while (pending.length) {
    const dir = pending.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      count++;
      if (count >= MAX_ENTRIES) throw new Error("Private state contains too many entries.");
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        checkDirectory(file);
        pending.push(file);
      } else {
        checkedFile(file);
      }
    }
  }

  function readText(file) {
    const { filename, stat } = checkedFile(file);
    const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      requireRegular(opened);
      if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size > MAX_TEXT_BYTES) {
        throw new Error("Private state file changed or exceeds the text limit.");
      }
      const bytes = Buffer.alloc(MAX_TEXT_BYTES + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
        if (!count) break;
        length += count;
      }
      if (length > MAX_TEXT_BYTES) throw new Error("Private state file exceeds the text limit.");
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    } finally {
      fs.closeSync(fd);
    }
  }

  function writeTextExclusive(file, text) {
    if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) {
      throw new Error("Private state text exceeds the limit.");
    }
    const { filename } = checkedFile(file, true);
    const fd = fs.openSync(filename, "wx");
    try {
      try {
        fs.writeFileSync(fd, text, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      fs.rmSync(filename, { force: true });
      throw error;
    }
  }

  function removeFile(file) {
    fs.unlinkSync(checkedFile(file).filename);
  }

  function makeDirectory(dir) {
    const filename = absoluteLocalPath(dir);
    if (!samePath(filename, absoluteRoot)) {
      checkDirectory(path.dirname(filename));
      try {
        fs.mkdirSync(filename);
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
    }
    checkDirectory(filename);
  }

  function prepareDatabase(file) {
    const { filename, stat } = checkedFile(file, true);
    for (const suffix of ["-journal", "-shm", "-wal"]) checkedFile(filename + suffix, true);
    if (!stat) {
      try {
        fs.closeSync(fs.openSync(filename, "wx"));
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
      checkedFile(filename);
    }
  }

  return { root: absoluteRoot, checkDirectory, readText, prepareDatabase, writeTextExclusive, makeDirectory, removeFile };
}
