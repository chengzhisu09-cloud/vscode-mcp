# pack-vsix.ps1 - build vscode-mcp-<version>.vsix by hand (no vsce / no npm on this box).
# The package layout is the same one the earlier 0.0.x/0.1.0/0.2.0 vsix used:
#   [Content_Types].xml
#   extension.vsixmanifest
#   extension/package.json, extension.js, mcp-bridge.mjs, flush-eng-log.mjs, readme.md
# ASCII only: PowerShell 5.1 reads .ps1 as ANSI.
param(
  [string]$Dir = $PSScriptRoot
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$pkgPath = Join-Path $Dir 'package.json'
$pkgText = [System.IO.File]::ReadAllText($pkgPath, [System.Text.Encoding]::UTF8)
$pkg = $pkgText | ConvertFrom-Json
$ver = [string]$pkg.version
$out = Join-Path $Dir ("vscode-mcp-" + $ver + ".vsix")
if (Test-Path $out) { Remove-Item $out -Force }

$contentTypes = @'
<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension=".js" ContentType="application/javascript"/><Default Extension=".json" ContentType="application/json"/><Default Extension=".md" ContentType="text/markdown"/><Default Extension=".mjs" ContentType="application/javascript"/><Default Extension=".vsixmanifest" ContentType="text/xml"/></Types>
'@

$manifest = @'
<?xml version="1.0" encoding="utf-8"?>
	<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
		<Metadata>
			<Identity Language="en-US" Id="vscode-mcp" Version="__VERSION__" Publisher="local" />
			<DisplayName>vscode-mcp</DisplayName>
			<Description xml:space="preserve">Local MCP bridge over VS Code: multi-root workspaces, read selections, dry-run patches, read grep hits back, token ledger, diff preview</Description>
			<Tags></Tags>
			<Categories></Categories>
			<GalleryFlags>Public</GalleryFlags>
			
			<Properties>
				<Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.90.0" />
				<Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
				<Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
				<Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
				<Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
				<Property Id="Microsoft.VisualStudio.Code.EnabledApiProposals" Value="" />
				
				<Property Id="Microsoft.VisualStudio.Code.ExecutesCode" Value="true" />
				
				
				
				
				
				
				<Property Id="Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown" Value="true" />
				<Property Id="Microsoft.VisualStudio.Services.Content.Pricing" Value="Free"/>

				
				
			</Properties>
			
			
		</Metadata>
		<Installation>
			<InstallationTarget Id="Microsoft.VisualStudio.Code"/>
		</Installation>
		<Dependencies/>
		<Assets>
			<Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
			<Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/readme.md" Addressable="true" />
		</Assets>
	</PackageManifest>
'@
$manifest = $manifest.Replace('__VERSION__', $ver)

$utf8 = New-Object System.Text.UTF8Encoding($false)
$zip = [System.IO.Compression.ZipFile]::Open($out, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  function Add-Text($name, $text) {
    $e = $zip.CreateEntry($name, [System.IO.Compression.CompressionLevel]::Optimal)
    $s = $e.Open()
    $bytes = $utf8.GetBytes($text)
    $s.Write($bytes, 0, $bytes.Length)
    $s.Dispose()
  }
  function Add-File($entryName, $srcPath) {
    $e = $zip.CreateEntry($entryName, [System.IO.Compression.CompressionLevel]::Optimal)
    $s = $e.Open()
    $bytes = [System.IO.File]::ReadAllBytes($srcPath)
    $s.Write($bytes, 0, $bytes.Length)
    $s.Dispose()
  }

  Add-Text '[Content_Types].xml' ($contentTypes.TrimStart("`r", "`n"))
  Add-Text 'extension.vsixmanifest' ($manifest.TrimStart("`r", "`n"))
  Add-File 'extension/package.json' $pkgPath
  Add-File 'extension/extension.js' (Join-Path $Dir 'extension.js')
  Add-File 'extension/mcp-bridge.mjs' (Join-Path $Dir 'mcp-bridge.mjs')
  Add-File 'extension/flush-eng-log.mjs' (Join-Path $Dir 'flush-eng-log.mjs')
  Add-File 'extension/readme.md' (Join-Path $Dir 'README.md')
}
finally {
  $zip.Dispose()
}

$hash = (Get-FileHash -Path $out -Algorithm SHA256).Hash.ToLower()
$len = (Get-Item $out).Length
Write-Host ("[pack-vsix] " + $out)
Write-Host ("[pack-vsix] version=" + $ver + " bytes=" + $len)
Write-Host ("[pack-vsix] sha256=" + $hash)

$zip2 = [System.IO.Compression.ZipFile]::OpenRead($out)
try {
  foreach ($e in $zip2.Entries) { Write-Host ("  " + $e.FullName + "  " + $e.Length + "B") }
}
finally { $zip2.Dispose() }
