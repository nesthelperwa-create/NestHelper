$ErrorActionPreference = "Stop"

Write-Host "NestHelper local setup" -ForegroundColor Green

if (!(Test-Path "package.json")) {
  throw "Run this script from the NestHelper project root (package.json was not found)."
}

if (!(Test-Path "package-lock.json")) {
  throw "package-lock.json is required for the normal NestHelper setup workflow. Do not substitute npm install unless a dependency change is intentional."
}

if (!(Test-Path ".env.local")) {
  Write-Host "Missing .env.local. Restore it from your secure local source or Vercel-managed values. Do not create or commit a placeholder containing real secrets." -ForegroundColor Yellow
  throw ".env.local is required before running the site locally."
}

Write-Host "Installing exact locked dependencies with npm ci..." -ForegroundColor Cyan
& npm ci
if ($LASTEXITCODE -ne 0) { throw "npm ci failed." }

Write-Host "Starting Next.js development server..." -ForegroundColor Cyan
& npm run dev
