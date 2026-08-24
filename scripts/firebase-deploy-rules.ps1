$ErrorActionPreference = "Stop"

$ProjectId = "nest-helper-reset-nc888n"

Write-Host "NestHelper Firestore rules deployment" -ForegroundColor Green
Write-Host "Use this only when firebase/firestore.rules intentionally changed." -ForegroundColor Yellow

if (!(Test-Path "firebase/firestore.rules")) {
  throw "firebase/firestore.rules was not found. Run this script from the NestHelper project root."
}

& firebase deploy --only firestore:rules --project $ProjectId
if ($LASTEXITCODE -ne 0) { throw "Firestore rules deployment failed." }
