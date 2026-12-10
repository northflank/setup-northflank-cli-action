# Setup Northflank CLI

Install the [Northflank CLI](https://www.npmjs.com/package/@northflank/cli) and log in with your
workflow's GitHub OIDC token, so you don't need to store a Northflank API key in GitHub.

## Set up a workload identity

In Northflank, create a workload identity with:

- **Token for:** External platforms
- **Trusted platform:** GitHub Actions
- **Conditions:** `repository_owner_id` is required. Also pin `repository_id`, and `ref` or
  `environment`, so only the workflows you intend can get a token. Get the IDs with
  `gh api repos/OWNER/REPO --jq '.owner.id, .id'`.
- **Role and projects:** the token gets the role's project permissions, in these projects only.

Copy the identity's ID from its **Use in your pipeline** snippet.

Don't trust workflows that run code from untrusted pull requests.

## Usage

The job needs the `id-token: write` permission.

```yaml
permissions:
  id-token: write
  contents: read

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: northflank/setup-northflank-cli-action@v1
        with:
          workload-identity: ${{ vars.NORTHFLANK_WORKLOAD_IDENTITY }}

      - run: northflank restart service --projectId my-project --serviceId my-service
```

With [Deploy to Northflank](https://github.com/northflank/deploy-to-northflank):

```yaml
- uses: northflank/setup-northflank-cli-action@v1
  id: northflank
  with:
    workload-identity: ${{ vars.NORTHFLANK_WORKLOAD_IDENTITY }}

- uses: northflank/deploy-to-northflank@v1
  with:
    northflank-api-key: ${{ steps.northflank.outputs.token }}
    project-id: my-project
    service-id: my-service
    image-path: ${{ steps.meta.outputs.tags }}
```

With the API directly:

```yaml
- run: curl -sSf -H "Authorization: Bearer $NF_API_TOKEN" "$NF_API_HOST/v1/projects/my-project/services"
```

## Inputs

| Name                | Required | Default                      | Description                                        |
| ------------------- | -------- | ---------------------------- | -------------------------------------------------- |
| `workload-identity` | No       |                              | ID of the workload identity. Empty skips the login |
| `version`           | No       | `latest`                     | CLI version to install                             |
| `api-host`          | No       | `https://api.northflank.com` | Northflank API host                                |

## Outputs

| Name         | Description                          |
| ------------ | ------------------------------------ |
| `token`      | Northflank API token, masked in logs |
| `expires-in` | Seconds until the token expires      |

The action adds `northflank` and `nf` to the `PATH`, and sets `NF_API_TOKEN` and `NF_API_HOST`
for later steps in the job.

## Notes

- The CLI is installed with npm and needs Node.js 22.13 or later on the runner.
- The token lasts for the identity's token lifetime, at most one hour, and can't be refreshed.
  Run the action again before it expires in longer jobs.
- GitHub doesn't pass masked outputs between jobs. Run the action in each job that needs a token.
- Pull requests from forks can't request an OIDC token.

## License

Released under the [MIT License](LICENSE).
