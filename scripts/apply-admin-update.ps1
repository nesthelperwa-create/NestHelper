$ErrorActionPreference = "Stop"

Write-Host "This legacy bulk-copy helper is intentionally disabled." -ForegroundColor Yellow
Write-Host "Current NestHelper updates use targeted replacement files so unrelated app/admin code is not overwritten." -ForegroundColor Cyan
Write-Host "Apply only the files included in the reviewed patch, then run npm run verify and inspect git status before staging." -ForegroundColor Cyan

throw "No files were changed. Use the current targeted patch workflow instead of this legacy bulk-copy script."
