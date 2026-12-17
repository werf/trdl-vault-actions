# trdl-vault-actions

Set of actions to publish releases of applications using trdl vault server:

- [werf/trdl-vault-actions/release](#release);
- [werf/trdl-vault-actions/publish](#publish).

## Release

```
release:
  name: Release
  runs-on: ubuntu-22.04
  steps:
    - name: Release with retry
      uses: werf/trdl-vault-actions/release@main
      with:
        vault-addr: ${{ secrets.TRDL_VAULT_ADDR }}
        project-name: werf
        git-tag: ${{ github.ref_name }}
        vault-auth-method: approle
        vault-role-id: ${{ secrets.TRDL_VAULT_ROLE_ID }}
        vault-secret-id: ${{ secrets.TRDL_VAULT_SECRET_ID }}
```

## Publish

```
publish:
  name: Publish
  runs-on: ubuntu-22.04
  steps:
    - name: Publish with retry
      uses: werf/trdl-vault-actions/publish@main
      with:
        vault-addr: ${{ secrets.TRDL_VAULT_ADDR }}
        project-name: werf
        vault-auth-method: approle
        vault-role-id: ${{ secrets.TRDL_VAULT_ROLE_ID }}
        vault-secret-id: ${{ secrets.TRDL_VAULT_SECRET_ID }}
```

## Common configuration

### Project name

There should be an instance of vault plugin vault-plugin-secrets-trdl enabled at some mount point. Each project uses a separate vault-plugin-secrets-trdl instance to perform releases. Project name is vault-plugin-secrets-trdl mount point. Project name configured as follows:

```
uses: werf/trdl-vault-actions/publish@main
with:
  project-name: myproject
```

### Authentication

To use static vault client token when performing vault requests set `vault-token` param:

```
uses: werf/trdl-vault-actions/publish@main
with:
  vault-token: ${{ secrets.VAULT_TOKEN }}
```

Authentication using `approle` method is also supported. Action will perform approle authentication to get client token before each request to the vault server.

```
uses: werf/trdl-vault-actions/publish@main
with:
  vault-auth-method: approle
  vault-role-id: ${{ secrets.VAULT_ROLE_ID }}
  vault-secret-id: ${{ secrets.VAULT_SECRET_ID }}
```

**NOTE** `vault-token` and `vault-auth-method=approle` params are mutually exclusive.

### Vault server

```
uses: werf/trdl-vault-actions/publish@main
with:
  vault-addr: ${{ secrets.VAULT_ADDR }}
```

### Retry

```
uses: werf/trdl-vault-actions/publish@main
with:
  retry: true
```

Controls whether retries are enabled for failed operations.

- **`true`** (default): Retries failures until `maxDelay` runs out: a failed or canceled task is started again after a minute, and a failed status or log request is repeated every 5 seconds. A create request that may have reached Vault without a usable answer is never repeated, so the task is not started twice. `maxDelay` is counted from the start of the action: a task restart is scheduled only if the one-minute delay fits within it, and after it no new poll retry or wait starts, while one already scheduled still runs. It does not stop a task that keeps running; the default is 6 hours (21600 seconds), which matches the GitHub job timeout.
- **`false`**: No retries. The first failure fails the action.

In both cases a failure to read the log of a finished task is only reported: the task's status decides the result.

Waiting while the server is busy with another task is not a retry: it happens in both cases, up to `maxDelay`. `maxDelay` takes digits only: `0` turns off both retries and this waiting, an empty value means the default of 21600, and any other value (such as `-1`, `1.5` or `6h`) fails the action.
