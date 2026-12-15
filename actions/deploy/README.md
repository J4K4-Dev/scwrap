# Publish or deploy Scwrap collections

Check out the commit that triggered the workflow and install the project's dependencies first. The action runs `./node_modules/.bin/scwrap build --out <temporary-directory>/bundle.scwrap` once from the repository root. Put `index.ts` there and pin a version of `@scwrap/deploy` that supports `build` in your lockfile.

Enable `release`, `deploy` or both. All switches default to `false`. Replace `<sha>` with the full commit of this action. Run it only on trusted commits.

```yaml
name: Publish collections
on:
  push:
    branches: [main]
permissions:
  contents: write
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      - run: npm ci
      - uses: J4K4-Dev/scwrap/actions/deploy@<sha>
        with:
          release: true
          deploy: true
          instance: ${{ vars.SCWRAP_URL }}
          deploy-token: ${{ secrets.SCWRAP_DEPLOY_TOKEN }}
```

## Release only

Keep just `release: true` under `with`. The action uses the workflow's `GITHUB_TOKEN` with `contents: write` to publish `bundle.scwrap` on `scwrap-<40-character GITHUB_SHA>` in the calling repository. It does not contact an instance or mark the release as latest. A rerun accepts an existing published asset only if its bytes match.

## Deploy only

Remove `release: true` and reduce permissions to `contents: read` for checkout. Set `instance` to the HTTPS base URL and `deploy-token` to the deploy token the instance issued for this repository's GitHub connection. No GitHub write permission or private repository read token is needed for deployment.

Before building, the action reads the generation with `GET /installations/deploy`. Both requests send `Authorization: Bearer <deploy-token>` and `X-Scwrap-Repository: <owner/repo>`. By default the `POST` to the same path sends the original file bytes as `application/json`, with `X-Scwrap-Commit` set to the full SHA and `X-Scwrap-Generation` set to the returned string or literal `null` for a first install.

To send original source to the instance, add `upload-source: true` alongside `deploy: true` and pin a CLI that supports `build --source-map-out`. The POST body then contains the bundle under `package` and the companion JSON under `sourceMaps`. Even with `release: true`, the action publishes only `bundle.scwrap` to GitHub.

The POST succeeds only with an HTTP 2xx response and a single JSON object with `"status": "active"`. A `pending` status or an empty or malformed response fails the step. HTTP is allowed only for local tests on `127.0.0.1`, `localhost` or `[::1]`.

With both switches enabled, publication happens between the build and the POST. A failed release stops deployment. A failed POST leaves the release available. On a generation conflict, check which commit should be live before rerunning. The action never retries the POST automatically.

## Local tests

Run `python3 actions/deploy/test.py -v` from this repository with Python 3.11+, Bash, curl and jq. The tests run the action script against a loopback HTTP server and stand-ins for the project CLI and GitHub CLI. They need no credentials or external services. On a runner, release mode needs `gh` and `cmp`; deploy mode needs curl and jq.
