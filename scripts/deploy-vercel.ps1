$ErrorActionPreference = "Stop"

Write-Host "NestHelper production verification" -ForegroundColor Green

if (!(Test-Path "package.json")) {
  throw "Run this script from the NestHelper project root."
}

Write-Host "Running npm run verify (typecheck + production build)..." -ForegroundColor Cyan
& npm run verify
if ($LASTEXITCODE -ne 0) { throw "Verification failed. Do not deploy." }

Write-Host "Verification passed." -ForegroundColor Green
Write-Host "Normal production deployment is GitHub main -> Vercel." -ForegroundColor Cyan
Write-Host "Review git status, stage only intended files, run git diff --cached --check/stat, commit, then git push origin main." -ForegroundColor Yellow
Write-Host "Do not use npx vercel --prod for the normal NestHelper workflow." -ForegroundColor Yellow
