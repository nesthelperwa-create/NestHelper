# PowerShell Setup

Use this workflow for the current NestHelper project on Windows.

## First-time / recreated dependency setup

1. Install a compatible Node.js release.
2. Extract/open the project folder.
3. Restore `.env.local` from the secure local source. Never commit or share it.
4. Open PowerShell in the project root.
5. Run:

```powershell
npm ci
npm run dev
```

Open:

```text
http://localhost:3000
```

## Production verification

Before every production code change is committed:

```powershell
npm run typecheck
npm run build
```

or:

```powershell
npm run verify
```

If `tsc` or `next` is not recognized, `node_modules` is usually missing. Run `npm ci`, then retry.

## Production deployment

NestHelper normally deploys through GitHub `main` to Vercel. Do not use `npx vercel --prod` for the routine workflow.

Example safe staging flow:

```powershell
git status --short
git add "path/to/intended-file.tsx"
git diff --cached --check
git diff --cached --stat
git status --short
git commit -m "Describe the change"
git push origin main
```

Do not use `git add .` for routine patches.

## Dependency warnings

`npm ci` may report dependency advisories. Do not run `npm audit fix --force` as part of a normal deployment. Dependency upgrades should be reviewed and tested separately.
